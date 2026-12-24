import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import type { Logging } from 'homebridge';
import CarAccess, { isAllowedAddress, TICKET_MS } from '../../src/carAccess.js';

const KEY = 'k'.repeat(40);

describe('car access', () => {
  const open: CarAccess[] = [];
  afterEach(() => open.splice(0).forEach((access) => access.stop()));

  async function setup(port = 0) {
    const calls: string[] = [];
    const lines: string[] = [];
    const state = { name: 'closed', unreachable: false, error: false, pending: false, now: 1_000_000 };
    const add = (line: string) => void lines.push(line);
    const log = { info: add, warn: add, error: add, debug: add } as unknown as Logging;
    const access = new CarAccess(log, {
      getDoorStateName: () => state.name,
      isDeviceUnreachable: () => state.unreachable,
      hasDeviceError: () => state.error,
      isCommandPending: () => state.pending,
      setTargetDoorState: async (value) => void calls.push(value === 0 ? 'open' : 'close'),
      triggerStop: async () => void calls.push('stop'),
    }, { key: KEY, port, host: '127.0.0.1', now: () => state.now });
    open.push(access);
    const listening = await access.start();
    const send = (init: RequestInit = {}, key = KEY, path = '/v1/door') =>
      fetch(`http://127.0.0.1:${listening}${path}`, { ...init, headers: { Authorization: `Bearer ${key}` } });
    const ticket = async () => (await (await send()).json() as { ticket: string }).ticket;
    const act = async (action: unknown, value?: string) =>
      (await send({ method: 'POST', body: JSON.stringify({ action, ticket: value ?? await ticket() }) })).status;
    return { calls, lines, state, send, ticket, act, listening };
  }

  it('gives the state', async () => {
    const { send, state, calls } = await setup();
    state.name = 'opening';
    const body = await (await send()).json() as Record<string, unknown>;
    assert.equal(body.state, 'opening');
    assert.equal(body.reachable, true);
    assert.deepEqual(calls, []);
  });

  it('opens, closes and stops', async () => {
    const { act, calls } = await setup();
    assert.deepEqual([await act('open'), await act('close'), await act('stop')], [202, 202, 202]);
    assert.deepEqual(calls, ['open', 'close', 'stop']);
  });

  it('refuses a wrong or missing key and never logs it', async () => {
    const { send, calls, lines, listening } = await setup();
    assert.equal((await send({}, 'wrong-key-wrong-key')).status, 401);
    assert.equal((await fetch(`http://127.0.0.1:${listening}/v1/door`)).status, 401);
    assert.equal((await send({ method: 'POST', body: '{"action":"open"}' }, 'wrong')).status, 401);
    assert.deepEqual(calls, []);
    assert.ok(!lines.join().includes('wrong-key') && !lines.join().includes(KEY));
    assert.equal(lines.filter((line) => line.includes('refused')).length, 1);
  });

  it('uses a ticket once, and only while it is fresh', async () => {
    const { act, ticket, state, calls } = await setup();
    const used = await ticket();
    assert.equal(await act('open', used), 202);
    assert.equal(await act('open', used), 409);
    const late = await ticket();
    state.now += TICKET_MS + 1;
    assert.equal(await act('open', late), 409);
    assert.equal(await act('open', 'made-up'), 409);
    assert.deepEqual(calls, ['open']);
  });

  it('refuses anything else', async () => {
    const { act, send, calls } = await setup();
    assert.equal(await act('toggle'), 400);
    assert.equal(await act(undefined), 400);
    assert.equal((await send({ method: 'POST', body: 'null' })).status, 400);
    assert.equal((await send({ method: 'POST', body: 'x'.repeat(5000) })).status, 400);
    assert.equal((await send({ method: 'DELETE' })).status, 405);
    assert.equal((await send({}, KEY, '/other')).status, 404);
    assert.deepEqual(calls, []);
  });

  it('does not command a door that is not answering', async () => {
    const { act, state, calls } = await setup();
    state.unreachable = true;
    assert.equal(await act('open'), 503);
    assert.deepEqual(calls, []);
  });

  it('never queues an open or close, but always stops', async () => {
    const { act, state, calls } = await setup();
    state.pending = true;
    assert.deepEqual([await act('open'), await act('close'), await act('stop')], [409, 409, 202]);
    assert.deepEqual(calls, ['stop']);
  });

  it('survives a busy port', async () => {
    const { listening } = await setup();
    const second = await setup(listening);
    assert.equal(second.listening, undefined);
    assert.ok(second.lines.some((line) => line.includes('could not start')));
  });

  it('only knows this machine and Tailscale', () => {
    for (const ip of ['127.0.0.1', '::1', '100.64.0.1', '::ffff:100.127.255.254', 'fd7a:115c:a1e0::1']) {
      assert.ok(isAllowedAddress(ip), ip);
    }
    for (const ip of [undefined, '', '192.168.1.5', '::ffff:10.0.0.2', '100.63.0.1', '100.128.0.1', '8.8.8.8', 'fd00::1']) {
      assert.ok(!isAllowedAddress(ip), String(ip));
    }
  });
});
