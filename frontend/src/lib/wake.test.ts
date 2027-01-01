import { test } from 'node:test';
import assert from 'node:assert/strict';
import { whenAwake } from './wake';

const noWait = async () => {};
const ok = { status: 200, data: { success: true } };

/** Answers each request with the next reply, and counts the requests. */
const server = (...replies: { status: number; data: unknown }[]) => {
  const s = { calls: 0, send: async () => replies[Math.min(s.calls++, replies.length - 1)] };
  return s;
};

test('asks again while Render answers for a sleeping API', async () => {
  const s = server({ status: 429, data: null }, { status: 503, data: null }, ok);
  assert.equal(await whenAwake(s.send, noWait), ok);
  assert.equal(s.calls, 3);
});

test('does not repeat errors that came from our own API', async () => {
  const s = server({ status: 502, data: { success: false, message: 'Shiprocket error' } }, ok);
  assert.equal((await whenAwake(s.send, noWait)).status, 502);
  assert.equal(s.calls, 1);
});

test('gives up in the end if the API never wakes', async () => {
  const s = server({ status: 503, data: null });
  assert.equal((await whenAwake(s.send, noWait)).status, 503);
  assert.ok(s.calls > 20 && s.calls < 100);
});
