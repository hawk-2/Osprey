import assert from 'node:assert/strict';
import { test } from 'bun:test';

import {
  AccountError,
  connectWithRetry,
  finishSignIn,
  getAssignment,
  getFile,
  getSnapshot,
  isBlackbaudCallback,
  isGoogleBlock,
  isLocalGateway,
  loadSnapshot,
  renewSignIn,
  startSignIn,
  type Account,
} from '../src/account.ts';
import type { Snapshot } from '../src/snapshot.ts';

const BASE = 'https://talon.example';
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

type Call = { url: string; init?: RequestInit };
function scripted(replies: (Response | Error)[]) {
  const calls: Call[] = [];
  const fetchFn = async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    const next = replies.shift();
    if (!next) throw new Error('no reply scripted');
    if (next instanceof Error) throw next;
    return next;
  };
  return { fetchFn, calls };
}

const snap = (ok: boolean, reason?: 'permission' | 'unavailable'): Snapshot => ({
  sources: [{ id: 'corvus', name: 'Blackbaud', ok, reason }],
  assignments: [],
  announcements: [],
});
const account: Account = {
  teamCode: 'TEAM',
  blackbaud: { session: 'SESSION-1', renewal: 'RENEW-1', instance: 'sampleschool' },
};

test('start sends the username with the team code and returns the address and attempt', async () => {
  const { fetchFn, calls } = scripted([json(200, { url: 'https://id.example/authorize', attempt: 'A1' })]);
  assert.deepEqual(await startSignIn(fetchFn, BASE, 'TEAM', 'ada'), { url: 'https://id.example/authorize', attempt: 'A1' });
  assert.equal(calls[0].url, `${BASE}/api/blackbaud/signin/start`);
  assert.equal((calls[0].init?.headers as Record<string, string>).authorization, 'Bearer TEAM');
  assert.deepEqual(JSON.parse(String(calls[0].init?.body)), { username: 'ada' });
});

test('finish and renew return the new sign-in', async () => {
  const reply = { session: 'S2', renewal: 'R2', instance: 'sampleschool' };
  const { fetchFn, calls } = scripted([json(200, reply), json(200, reply)]);
  assert.deepEqual(await finishSignIn(fetchFn, BASE, 'TEAM', 'A1', 'https://pasted'), reply);
  assert.deepEqual(JSON.parse(String(calls[0].init?.body)), { attempt: 'A1', callback: 'https://pasted' });
  assert.deepEqual(await renewSignIn(fetchFn, BASE, 'TEAM', 'R1'), reply);
});

test('each failure is told apart: wrong team code, bad address, expired, unreachable', async () => {
  const kind = async (reply: Response | Error) => {
    const { fetchFn } = scripted([reply]);
    try {
      await finishSignIn(fetchFn, BASE, 'TEAM', 'A', 'B');
      return 'none';
    } catch (error) {
      assert.ok(error instanceof AccountError);
      return error.kind;
    }
  };
  assert.equal(await kind(json(401, { error: 'unauthorized' })), 'bad-code');
  assert.equal(await kind(json(401, { error: 'The Blackbaud sign-in has expired. Sign in again.' })), 'expired');
  assert.equal(await kind(json(400, { error: 'That sign-in timed out. Start again.' })), 'bad-request');
  assert.equal(await kind(json(502, { error: "Blackbaud didn't accept that." })), 'unavailable');
  assert.equal(await kind(json(429, { error: 'Too many sign-in attempts. Wait a minute.' })), 'unavailable');
  assert.equal(await kind(new Error('offline')), 'unavailable');
  assert.equal(await kind(new Response('<html>', { status: 502 })), 'unavailable');
});

test('a bad answer from the service is reported, not trusted', async () => {
  const { fetchFn } = scripted([json(200, { session: 'S' })]);
  await assert.rejects(renewSignIn(fetchFn, BASE, 'TEAM', 'R'), (error: unknown) => error instanceof AccountError && error.kind === 'unavailable');
});

test('the snapshot request carries the team code and the session, and local use sends neither', async () => {
  const hosted = scripted([json(200, snap(true))]);
  await getSnapshot(hosted.fetchFn, BASE, account);
  const sent = hosted.calls[0].init?.headers as Record<string, string>;
  assert.equal(sent.authorization, 'Bearer TEAM');
  assert.equal(sent['x-talon-blackbaud-session'], 'SESSION-1');

  const local = scripted([json(200, snap(true))]);
  await getSnapshot(local.fetchFn, 'http://127.0.0.1:8787', { teamCode: '' });
  assert.deepEqual(local.calls[0].init?.headers, {});
});

test('a rejected team code is its own failure', async () => {
  const { fetchFn } = scripted([json(401, { error: 'unauthorized' })]);
  await assert.rejects(getSnapshot(fetchFn, BASE, account), (error: unknown) => error instanceof AccountError && error.kind === 'bad-code');
});

test('a refused session is renewed and the read repeated with the new one', async () => {
  const renewed = { session: 'SESSION-2', renewal: 'RENEW-2', instance: 'sampleschool' };
  const { fetchFn, calls } = scripted([json(200, snap(false, 'permission')), json(200, renewed), json(200, snap(true))]);
  const saved: Account[] = [];
  const result = await loadSnapshot(fetchFn, BASE, account, (next) => saved.push(next));
  assert.equal(result.sources[0].ok, true);
  assert.deepEqual(saved, [{ teamCode: 'TEAM', blackbaud: renewed }]);
  assert.equal((calls[2].init?.headers as Record<string, string>)['x-talon-blackbaud-session'], 'SESSION-2');
  assert.equal(calls.length, 3, 'one renewal and one retry, never a loop');
});

test('when the renewal is refused too, the saved sign-in stays and the first read is returned', async () => {
  const { fetchFn, calls } = scripted([json(200, snap(false, 'permission')), json(401, { error: 'The Blackbaud sign-in has expired. Sign in again.' })]);
  const saved: Account[] = [];
  let expired = 0;
  const result = await loadSnapshot(fetchFn, BASE, account, (next) => saved.push(next), undefined, {
    onExpired: () => (expired += 1),
  });
  assert.equal(result.sources[0].ok, false);
  assert.deepEqual(saved, [], 'the account is never dropped, so the student stays in the app');
  assert.equal(expired, 1, 'the caller is told the sign-in needs renewing by hand');
  assert.equal(calls.length, 2, 'the refused renewal is not tried again');
});

test('the rotated sign-in is saved before it is used for the second read', async () => {
  const renewed = { session: 'SESSION-2', renewal: 'RENEW-2', instance: 'sampleschool' };
  const order: string[] = [];
  const fetchFn = async (url: string) => {
    order.push(url.split('/').at(-1) ?? '');
    if (url.endsWith('/renew')) return json(200, renewed);
    return json(200, order.filter((step) => step === 'snapshot').length === 1 ? snap(false, 'permission') : snap(true));
  };
  const result = await loadSnapshot(fetchFn, BASE, account, async () => {
    // A slow keychain write: the second read must wait for it.
    await new Promise((resolve) => setTimeout(resolve, 20));
    order.push('saved');
  });
  assert.equal(result.sources[0].ok, true);
  assert.deepEqual(order, ['snapshot', 'renew', 'saved', 'snapshot']);
});

test('a failed second read still keeps the saved renewal and returns the first read', async () => {
  const renewed = { session: 'SESSION-2', renewal: 'RENEW-2', instance: 'sampleschool' };
  const { fetchFn } = scripted([json(200, snap(false, 'permission')), json(200, renewed), json(500, {}), json(500, {})]);
  const saved: Account[] = [];
  const result = await loadSnapshot(fetchFn, BASE, account, (next) => saved.push(next));
  assert.equal(result.sources[0].ok, false);
  assert.deepEqual(saved, [{ teamCode: 'TEAM', blackbaud: renewed }]);
});

test('a renewal that only fails to connect keeps the sign-in for the next try', async () => {
  const { fetchFn } = scripted([json(200, snap(false, 'permission')), new Error('offline')]);
  const saved: Account[] = [];
  const result = await loadSnapshot(fetchFn, BASE, account, (next) => saved.push(next));
  assert.equal(result.sources[0].ok, false);
  assert.deepEqual(saved, []);
});

test('other failures and healthy reads never touch the renewal', async () => {
  for (const reply of [snap(true), snap(false, 'unavailable')]) {
    const { fetchFn, calls } = scripted([json(200, reply)]);
    await loadSnapshot(fetchFn, BASE, account, () => assert.fail('no renewal expected'));
    assert.equal(calls.length, 1);
  }
  const { fetchFn, calls } = scripted([json(200, snap(false, 'permission'))]);
  await loadSnapshot(fetchFn, BASE, { teamCode: 'TEAM' }, () => assert.fail('nothing to renew'));
  assert.equal(calls.length, 1, 'with no saved sign-in there is nothing to renew');
});

test('only this computer counts as a local gateway', () => {
  assert.equal(isLocalGateway('http://127.0.0.1:8787'), true);
  assert.equal(isLocalGateway('http://localhost:8787'), true);
  assert.equal(isLocalGateway('https://gateway.example'), false);
  assert.equal(isLocalGateway('https://127.0.0.1.evil.example'), false);
});

test('only Blackbaud\'s own callback with a state and a code counts', () => {
  const base = 'https://sts.sky.blackbaud.com/azureadb2c/v2/callback/bbid';
  assert.equal(isBlackbaudCallback(`${base}?state=S&code=C`), true);
  assert.equal(isBlackbaudCallback(`${base}/?code=C&state=S`), true);
  assert.equal(isBlackbaudCallback(`  ${base}?state=S&code=C%2B1  `), true);
  assert.equal(isBlackbaudCallback(`${base}?state=S`), false, 'no code');
  assert.equal(isBlackbaudCallback(`${base}?code=C`), false, 'no state');
  assert.equal(isBlackbaudCallback(`http://sts.sky.blackbaud.com/azureadb2c/v2/callback/bbid?state=S&code=C`), false);
  assert.equal(isBlackbaudCallback(`https://sts.sky.blackbaud.com.evil.example/azureadb2c/v2/callback/bbid?state=S&code=C`), false);
  assert.equal(isBlackbaudCallback(`https://evil.example/?next=${base}?state=S&code=C`), false);
  assert.equal(isBlackbaudCallback('https://accounts.google.com/signin'), false);
  assert.equal(isBlackbaudCallback('not a url'), false);
});

test('Google\'s embedded-browser refusal is recognised', () => {
  assert.equal(isGoogleBlock('https://accounts.google.com/signin/oauth/error/v2?authError=x'), true);
  assert.equal(isGoogleBlock('https://accounts.google.com/v3/signin/rejected?x=1'), true);
  assert.equal(isGoogleBlock('https://example.com/?error=disallowed_useragent'), true);
  assert.equal(isGoogleBlock('https://accounts.google.com/v3/signin/identifier'), false);
});

test('a request that fails to connect is tried once more, and one that got an answer is not', async () => {
  let calls = 0;
  const flaky = async () => {
    calls += 1;
    if (calls === 1) throw new TypeError('Network request failed');
    return new Response('ok', { status: 200 });
  };
  assert.equal((await connectWithRetry(flaky, 'https://x', {}, { delayMs: 1 })).status, 200);
  assert.equal(calls, 2);

  let answered = 0;
  const erroring = async () => {
    answered += 1;
    return new Response('no', { status: 500 });
  };
  assert.equal((await connectWithRetry(erroring, 'https://x', {}, { delayMs: 1 })).status, 500);
  assert.equal(answered, 1, 'an error answer is final');

  let always = 0;
  const down = async () => {
    always += 1;
    throw new TypeError('Network request failed');
  };
  await assert.rejects(connectWithRetry(down, 'https://x', {}, { delayMs: 1 }), TypeError);
  assert.equal(always, 2, 'one retry, no loop');

  let once = 0;
  const single = async () => {
    once += 1;
    throw new TypeError('x');
  };
  await assert.rejects(connectWithRetry(single, 'https://x', {}, { retry: false }), TypeError);
  assert.equal(once, 1);
});

test('start and renew are retried after a failed connection, but finishing a sign-in never is', async () => {
  const attempts: string[] = [];
  const failThenAnswer = (reply: unknown) => {
    let first = true;
    return async (url: string) => {
      attempts.push(url.split('/').at(-1) ?? '');
      if (first) {
        first = false;
        throw new TypeError('Network request failed');
      }
      return new Response(JSON.stringify(reply), { status: 200 });
    };
  };
  const reply = { session: 'S', renewal: 'R', instance: 'i', url: 'https://u', attempt: 'A' };
  await startSignIn(failThenAnswer(reply), BASE, 'T', 'ada');
  await renewSignIn(failThenAnswer(reply), BASE, 'T', 'R');
  assert.deepEqual(attempts, ['start', 'start', 'renew', 'renew']);

  attempts.length = 0;
  const failing = async (url: string) => {
    attempts.push(url.split('/').at(-1) ?? '');
    throw new TypeError('Network request failed');
  };
  await assert.rejects(finishSignIn(failing, BASE, 'T', 'A', 'https://cb'), (e: unknown) => e instanceof AccountError && e.kind === 'unavailable');
  assert.deepEqual(attempts, ['finish'], 'the single-use address is sent once');
});

test('an assignment comes back with its instructions and only well-formed files', async () => {
  const { calls, fetchFn } = scripted([
    json(200, {
      instructions: 'Read chapter 4.',
      resources: ['notes.pdf', 7],
      files: [{ id: 'f1', name: 'notes.pdf' }, { id: 'f2' }, null],
    }),
  ]);
  const content = await getAssignment(fetchFn, BASE, account, 'a1');
  assert.deepEqual(content, {
    instructions: 'Read chapter 4.',
    resources: ['notes.pdf'],
    files: [{ id: 'f1', name: 'notes.pdf' }],
  });
  assert.equal(calls[0].url, `${BASE}/api/blackbaud/assignment`);
  assert.deepEqual(JSON.parse(String(calls[0].init?.body)), { id: 'a1' });
});

test('an attached file comes back as bytes, or nothing when the school cannot send it', async () => {
  const { calls, fetchFn } = scripted([new Response(new Uint8Array([37, 80, 68, 70])), json(422, {})]);
  assert.deepEqual([...(await getFile(fetchFn, BASE, account, 'f1'))!], [37, 80, 68, 70]);
  assert.equal(await getFile(fetchFn, BASE, account, 'f1'), undefined);
  assert.equal(calls[0].url, `${BASE}/api/blackbaud/file`);
});

test('an expired sign-in stops assignment and file reads', async () => {
  const { fetchFn } = scripted([json(401, {}), json(403, {})]);
  const expired = (error: unknown) => error instanceof AccountError && error.kind === 'expired';
  await assert.rejects(getAssignment(fetchFn, BASE, account, 'a1'), expired);
  await assert.rejects(getFile(fetchFn, BASE, account, 'f1'), expired);
});
