import { test } from 'bun:test';
import assert from 'node:assert/strict';
import { openSignInPopup, showSignIn, waitForCallback } from '../src/index.ts';

test('popup opens immediately and the supplied proxy receives the attempt', () => {
  let address = '';
  const popup = { location: { href: '' } } as unknown as Window;
  const browser = { open: (url: string | URL | undefined) => { address = String(url); return popup; } } as Pick<Window, 'open'>;
  assert.equal(openSignInPopup(browser), popup);
  assert.equal(address, 'about:blank');
  showSignIn(popup, 'https://identity.invalid/start', 'attempt', '/proxy', 'https://app.invalid');
  const url = new URL(popup.location.href);
  assert.equal(url.origin + url.pathname, 'https://app.invalid/proxy');
  assert.equal(url.searchParams.get('url'), 'https://identity.invalid/start');
  assert.equal(url.searchParams.get('attempt'), 'attempt');
});

test('callback checks origin and attempt, delivers once and clears storage', () => {
  const listeners = new Map<string, (event: any) => void>();
  const browser = { location: { origin: 'https://app.invalid' }, addEventListener: (name: string, fn: (event: any) => void) => listeners.set(name, fn), removeEventListener: (name: string) => listeners.delete(name) } as unknown as Window;
  let channelClosed = false;
  const channel = { onmessage: null, close: () => { channelClosed = true; } } as unknown as BroadcastChannel;
  const removed: string[] = [], received: string[] = [];
  const stop = waitForCallback('current', url => received.push(url), { browser, storage: { removeItem: key => removed.push(key) }, createChannel: () => channel });
  const data = { type: 'talon:blackbaud-callback', url: 'https://callback.invalid', attempt: 'current' };
  listeners.get('message')!({ origin: 'https://other.invalid', data });
  listeners.get('message')!({ origin: 'https://app.invalid', data: { ...data, attempt: 'old' } });
  assert.deepEqual(received, []);
  listeners.get('storage')!({ key: 'talon.signin.callback', newValue: JSON.stringify(data) });
  assert.deepEqual(received, [data.url]);
  assert.deepEqual(removed, ['talon.signin.callback']);
  assert.equal(channelClosed, true);
  assert.equal(listeners.size, 0);
  stop();
});

test('callback falls back when broadcast and storage are unavailable', () => {
  const listeners = new Map<string, (event: any) => void>();
  const browser = { location: { origin: 'https://app.invalid' }, addEventListener: (name: string, fn: (event: any) => void) => listeners.set(name, fn), removeEventListener: (name: string) => listeners.delete(name) } as unknown as Window;
  let received = '';
  waitForCallback('a', url => { received = url; }, { browser, storage: { removeItem: () => { throw new Error('blocked'); } }, createChannel: () => { throw new Error('unavailable'); } });
  listeners.get('message')!({ origin: 'https://app.invalid', data: { type: 'talon:blackbaud-callback', url: 'https://callback.invalid', attempt: 'a' } });
  assert.equal(received, 'https://callback.invalid');
});
