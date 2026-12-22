import { test } from 'bun:test';
import assert from 'node:assert/strict';
import { AccountError, connectWithRetry, updateAssignmentProgress, type Account } from '../src/index.ts';

const account: Account = { teamCode: 'token', blackbaud: { session: 'session', renewal: 'renewal', instance: 'school' } };
test('progress update includes expected progress and does not repeat a failed write', async () => {
  let calls = 0;
  const fetchFn = async (_url: string, init?: RequestInit) => {
    calls++;
    assert.deepEqual(JSON.parse(String(init?.body)), { id: 'corvus:a', progress: 'completed', expectedProgress: 'in-progress' });
    assert.equal((init?.headers as Record<string, string>)['x-talon-blackbaud-session'], 'session');
    return new Response(JSON.stringify({ progress: 'completed' }), { status: 200 });
  };
  assert.deepEqual(await updateAssignmentProgress(fetchFn, 'https://gateway.invalid', account, 'corvus:a', 'completed', 'in-progress'), { progress: 'completed' });
  assert.equal(calls, 1);
  await assert.rejects(updateAssignmentProgress(async () => { calls++; throw new Error('offline'); }, 'https://gateway.invalid', account, 'corvus:a', 'completed'), (error: unknown) => error instanceof AccountError && error.kind === 'unavailable');
  assert.equal(calls, 2);
});

test('connection retry uses injected sleep and stops when aborted', async () => {
  const delays: number[] = [];
  let calls = 0;
  await connectWithRetry(async () => { if (++calls === 1) throw new Error('offline'); return new Response(); }, 'https://gateway.invalid', {}, { delayMs: 7, sleep: async ms => { delays.push(ms); } });
  assert.deepEqual(delays, [7]);
  const controller = new AbortController(); controller.abort();
  await assert.rejects(connectWithRetry(async () => { throw new Error('aborted'); }, 'https://gateway.invalid', { signal: controller.signal }, { sleep: async () => assert.fail('no retry') }));
});
