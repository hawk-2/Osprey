import assert from 'node:assert/strict';
import { test } from 'bun:test';

import {
  latestSync,
  nextRefreshDelay,
  mayTrySilentSignIn,
  OLD_AFTER_MS,
  oldRecordsSince,
  retryDelay,
  signInNeeded,
  singleFlight,
  worthRetrying,
  type SilentSignInContext,
} from '../src/refresh.ts';
import type { SourceStatus } from '../src/snapshot.ts';

const gate = () => {
  let release!: (value: string) => void;
  const done = new Promise<string>((resolve) => (release = resolve));
  return { done, release };
};

test('a second call while a read runs joins it instead of starting another', async () => {
  const flight = singleFlight<string>();
  const { done, release } = gate();
  let started = 0;
  const job = () => {
    started += 1;
    return done;
  };
  const first = flight.run(job);
  const second = flight.run(job);
  assert.equal(first, second, 'both callers hold the same promise');
  assert.equal(started, 1, 'one renewal at a time');
  release('ok');
  assert.equal(await first, 'ok');
  assert.equal(flight.running(), false);
  await flight.run(async () => 'again');
  assert.equal(started, 1, 'a finished read lets the next one start');
});

test('a read that fails clears the flight, so the next call can try again', async () => {
  const flight = singleFlight<string>();
  await assert.rejects(flight.run(() => Promise.reject(new Error('offline'))), /offline/);
  assert.equal(await flight.run(async () => 'ok'), 'ok');
});

test('runAfter waits for the running read and then reads once more, shared by every caller', async () => {
  const flight = singleFlight<string>();
  const { done, release } = gate();
  let started = 0;
  const running = flight.run(() => {
    started += 1;
    return done;
  });
  const next = () => {
    started += 1;
    return Promise.resolve(`read ${started}`);
  };
  const a = flight.runAfter(next);
  const b = flight.runAfter(next);
  assert.equal(a, b);
  assert.equal(started, 1, 'nothing new starts until the running read ends');
  release('first');
  await running;
  assert.equal(await a, 'read 2');
  assert.equal(started, 2, 'one extra read, not one per caller');
  assert.equal(await flight.runAfter(async () => 'idle'), 'idle', 'with nothing running it just reads');
});

test('forget lets a changed sign-in start its own read while the old one winds down', async () => {
  const flight = singleFlight<string>();
  const old = gate();
  const stale = flight.run(() => old.done);
  flight.forget();
  assert.equal(await flight.run(async () => 'new'), 'new');
  old.release('old');
  assert.equal(await stale, 'old');
  assert.equal(flight.running(), false, 'the old read finishing does not clear a newer one');
});

test('retries wait 30 s, 1 min, 2 min, then 5 min each', () => {
  assert.deepEqual([0, 1, 2, 3, 4, 10].map(retryDelay), [30_000, 60_000, 120_000, 300_000, 300_000, 300_000]);
  assert.equal(retryDelay(-1), 30_000);
});

const source = (over: Partial<SourceStatus>): SourceStatus => ({ id: 'corvus', name: 'Blackbaud', ok: true, ...over });
const NOW = Date.parse('2026-12-16T12:00:00Z');

test('only records that are old and not current earn a line on Home', () => {
  const hoursAgo = (h: number) => new Date(NOW - h * 3_600_000).toISOString();
  assert.equal(oldRecordsSince([source({ ok: false, syncedAt: hoursAgo(1) })], NOW), undefined, 'a recent miss is quiet');
  assert.equal(oldRecordsSince([source({ ok: true, syncedAt: hoursAgo(20) })], NOW), undefined, 'a current source is quiet');
  assert.equal(oldRecordsSince([source({ ok: false })], NOW), undefined, 'a source that never read has nothing to date');
  assert.equal(oldRecordsSince([source({ ok: false, syncedAt: hoursAgo(7) })], NOW), hoursAgo(7));
  const edge = new Date(NOW - OLD_AFTER_MS).toISOString();
  assert.equal(oldRecordsSince([source({ ok: false, syncedAt: edge })], NOW), undefined, 'exactly six hours is not yet old');
  assert.equal(
    oldRecordsSince(
      [source({ id: 'a', ok: false, syncedAt: hoursAgo(8) }), source({ id: 'b', ok: false, syncedAt: hoursAgo(30) })],
      NOW,
    ),
    hoursAgo(30),
    'the oldest stale source is the one reported',
  );
});

test('the last sync is the newest read of any source', () => {
  assert.equal(latestSync([]), undefined);
  assert.equal(latestSync([source({})]), undefined);
  assert.equal(
    latestSync([source({ syncedAt: '2026-12-14T08:12:00Z' }), source({ id: 'm', syncedAt: '2026-12-15T09:00:00Z' })]),
    '2026-12-15T09:00:00Z',
  );
});

test('a read is worth retrying when it threw or a source was unreachable, not when one needs permission', () => {
  assert.equal(worthRetrying([source({})], false), false);
  assert.equal(worthRetrying([source({})], true), true);
  assert.equal(worthRetrying([source({ ok: false, reason: 'unavailable' })], false), true);
  assert.equal(worthRetrying([source({ ok: false, reason: 'permission' })], false), false);
});

const ready: SilentSignInContext = {
  needed: true,
  attempted: false,
  running: false,
  username: 'ada',
  appState: 'active',
  platform: 'ios',
  canEmbed: true,
};

test('the hidden sign-in runs once, in the foreground, with a username, and never on the web', () => {
  assert.equal(mayTrySilentSignIn(ready), true);
  assert.equal(mayTrySilentSignIn({ ...ready, needed: false }), false);
  assert.equal(mayTrySilentSignIn({ ...ready, attempted: true }), false, 'one attempt per launch');
  assert.equal(mayTrySilentSignIn({ ...ready, running: true }), false);
  assert.equal(mayTrySilentSignIn({ ...ready, username: '  ' }), false);
  assert.equal(mayTrySilentSignIn({ ...ready, appState: 'background' }), false);
  assert.equal(mayTrySilentSignIn({ ...ready, appState: 'inactive' }), false);
  assert.equal(mayTrySilentSignIn({ ...ready, platform: 'web' }), false);
  assert.equal(mayTrySilentSignIn({ ...ready, canEmbed: false }), false);
});

test('the student is asked only after the hidden attempt fails, or when it could never run', () => {
  const can = { username: 'ada', platform: 'ios', canEmbed: true };
  assert.equal(signInNeeded(false, { attempted: true, running: false }, can), false);
  assert.equal(signInNeeded(true, { attempted: false, running: false }, can), false, 'the attempt has not started yet');
  assert.equal(signInNeeded(true, { attempted: true, running: true }, can), false, 'still trying');
  assert.equal(signInNeeded(true, { attempted: true, running: false }, can), true, 'the attempt gave up');
  assert.equal(signInNeeded(true, { attempted: false, running: false }, { ...can, username: '' }), true);
  assert.equal(signInNeeded(true, { attempted: false, running: false }, { ...can, platform: 'web' }), true);
  assert.equal(signInNeeded(true, { attempted: false, running: false }, { ...can, canEmbed: false }), true);
});

test('foreground refresh timing respects return, retry and paused states', () => {
  const base = { active: true, signedIn: true, preview: false, needsAuth: false, failures: 0, lastRead: 1_000, now: 31_000, returning: false };
  assert.equal(nextRefreshDelay(base), 270_000);
  assert.equal(nextRefreshDelay({ ...base, returning: true, now: 61_001 }), 0);
  assert.equal(nextRefreshDelay({ ...base, returning: true, now: 61_000 }), 240_000);
  assert.equal(nextRefreshDelay({ ...base, failures: 2, returning: true }), 30_000);
  for (const change of [{ active: false }, { signedIn: false }, { preview: true }, { needsAuth: true }]) assert.equal(nextRefreshDelay({ ...base, ...change }), null);
});
