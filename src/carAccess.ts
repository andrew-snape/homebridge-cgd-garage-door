import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Logging } from 'homebridge';

// The part of the door this endpoint may use. The state comes from the last
// poll, so asking for it never adds a request to a device that only handles
// one connection at a time.
export interface CarAccessDoor {
  getDoorStateName: () => string;
  isDeviceUnreachable: () => boolean;
  hasDeviceError: () => boolean;
  isCommandPending: () => boolean;
  // Sent at most once, and dropped if not sent before `onceBefore` (performance.now()).
  setTargetDoorState: (value: number, onceBefore: number) => Promise<void>;
  triggerStop: () => Promise<void>;
}

export interface CarAccessOptions {
  key: string;
  port: number;
  now?: () => number;
  // Tests listen on loopback only.
  host?: string;
}

export const CAR_ACCESS_PORT = 8582;
export const MIN_KEY_LENGTH = 32;
// A command must carry the ticket of a recent status reply. Tickets work once
// and expire, so a delayed or repeated request can't move the door later.
export const TICKET_MS = 20000;
// The car may drive off: an open or close that can't be sent by then is dropped.
export const SEND_WITHIN_MS = 6000;
const MAX_TICKETS = 20;
const MAX_BODY_BYTES = 1024;
const REFUSAL_LOG_MS = 10 * 60 * 1000;

const PATH = '/v1/door';
const ACTIONS = ['open', 'close', 'stop'] as const;
type Action = typeof ACTIONS[number];

// Only this machine and Tailscale's own ranges (100.64.0.0/10 and
// fd7a:115c:a1e0::/48). Loopback covers "tailscale serve" and userspace mode.
export function isAllowedAddress(address?: string): boolean {
  const ip = (address ?? '').toLowerCase().replace(/^::ffff:/, '');
  if (ip === '::1' || ip.startsWith('127.')) {
    return true;
  }
  if (ip.startsWith('fd7a:115c:a1e0:')) {
    return true;
  }
  const match = /^100\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(ip);
  return !!match && +match[1] >= 64 && +match[1] <= 127;
}

const digest = (text: string) => createHash('sha256').update(text).digest();

export default class CarAccess {
  private server?: Server;
  private readonly keyDigest: Buffer;
  private readonly now: () => number;
  private readonly tickets = new Map<string, number>();
  private readonly refusals = new Map<string, number>();

  constructor(
    private readonly log: Logging,
    private readonly door: CarAccessDoor,
    private readonly options: CarAccessOptions,
  ) {
    this.keyDigest = digest(options.key);
    this.now = options.now ?? (() => performance.now());
  }

  // Resolves with the port, or undefined if it couldn't listen. Never throws:
  // a busy port must not take Homebridge down.
  start = (): Promise<number | undefined> => new Promise((resolve) => {
    const server = createServer((request, response) => {
      this.handle(request, response).catch(() => this.reply(response, 500, { error: 'failed' }));
    });
    server.requestTimeout = 10000;
    server.headersTimeout = 5000;
    server.maxConnections = 10;
    server.on('error', (error) => {
      this.log.error(`Car access could not start: ${error.message}`);
      resolve(undefined);
    });
    server.listen(this.options.port, this.options.host, () => {
      const { port } = server.address() as AddressInfo;
      this.log.info(`Car access is listening on port ${port}, for Tailscale devices only`);
      resolve(port);
    });
    this.server = server;
  });

  stop = () => {
    this.server?.close();
    this.server?.closeAllConnections();
  };

  private reply = (response: ServerResponse, code: number, body: object) => {
    if (response.headersSent) {
      return;
    }
    response.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Connection': 'close' });
    response.end(JSON.stringify(body));
  };

  private refused = (address: string, why: string) => {
    const last = this.refusals.get(address);
    if (last !== undefined && this.now() - last < REFUSAL_LOG_MS) {
      return;
    }
    if (this.refusals.size >= 100) {
      this.refusals.clear();
    }
    this.refusals.set(address, this.now());
    this.log.warn(`Car access refused a request: ${why}`);
  };

  private hasKey = (request: IncomingMessage): boolean => {
    const match = /^Bearer (.+)$/.exec(request.headers.authorization ?? '');
    return !!match && timingSafeEqual(digest(match[1]), this.keyDigest);
  };

  private status = () => ({
    state: this.door.getDoorStateName(),
    reachable: !this.door.isDeviceUnreachable() && !this.door.hasDeviceError(),
  });

  private newTicket = (): string => {
    for (const [ticket, at] of this.tickets) {
      if (this.now() - at > TICKET_MS || this.tickets.size >= MAX_TICKETS) {
        this.tickets.delete(ticket);
      }
    }
    const ticket = randomBytes(16).toString('hex');
    this.tickets.set(ticket, this.now());
    return ticket;
  };

  private useTicket = (ticket: unknown): boolean => {
    if (typeof ticket !== 'string') {
      return false;
    }
    const at = this.tickets.get(ticket);
    this.tickets.delete(ticket);
    return at !== undefined && this.now() - at <= TICKET_MS;
  };

  private readBody = async (request: IncomingMessage): Promise<{ action?: unknown; ticket?: unknown } | undefined> => {
    let text = '';
    for await (const chunk of request) {
      text += chunk;
      if (text.length > MAX_BODY_BYTES) {
        return undefined;
      }
    }
    try {
      const body = JSON.parse(text);
      return body && typeof body === 'object' ? body : undefined;
    } catch {
      return undefined;
    }
  };

  private handle = async (request: IncomingMessage, response: ServerResponse) => {
    const address = request.socket.remoteAddress ?? 'unknown';
    if (!isAllowedAddress(address)) {
      this.refused(address, 'not a Tailscale address');
      request.socket.destroy();
      return;
    }
    if (!this.hasKey(request)) {
      this.refused(address, 'wrong key');
      this.reply(response, 401, { error: 'key' });
      return;
    }
    if (request.url !== PATH) {
      this.reply(response, 404, { error: 'path' });
      return;
    }
    if (request.method === 'GET') {
      this.reply(response, 200, { ...this.status(), ticket: this.newTicket() });
      return;
    }
    if (request.method !== 'POST') {
      this.reply(response, 405, { error: 'method' });
      return;
    }

    const body = await this.readBody(request);
    const action = ACTIONS.find((name) => name === body?.action);
    if (!body || !action) {
      this.reply(response, 400, { error: 'action' });
      return;
    }
    if (!this.useTicket(body.ticket)) {
      this.reply(response, 409, { error: 'ticket' });
      return;
    }
    if (!this.status().reachable) {
      this.reply(response, 503, { error: 'door' });
      return;
    }
    // Never queued behind another command: it could move the door after the car
    // has gone. A stop always goes through.
    if (action !== 'stop' && this.door.isCommandPending()) {
      this.reply(response, 409, { error: 'busy' });
      return;
    }
    this.log.info(`Car access: ${action} requested`);
    this.move(action);
    // Accepted, not done: the caller reads the state again to see it move.
    this.reply(response, 202, { accepted: true });
  };

  private move = (action: Action) => {
    if (action === 'stop') {
      this.door.triggerStop();
    } else {
      this.door.setTargetDoorState(action === 'open' ? 0 : 1, performance.now() + SEND_WITHIN_MS);
    }
  };
}
