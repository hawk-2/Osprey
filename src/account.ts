import { readSnapshot, type Snapshot } from './snapshot.ts';

/** What the Blackbaud sign-in returns. The session is short-lived; the renewal makes a new one. */
export type Blackbaud = { session: string; renewal: string; instance: string };

/** Kept on this phone only. The team code authorizes the gateway. */
export type Account = { teamCode: string; blackbaud?: Blackbaud };

export type AccountFailure = 'bad-code' | 'bad-request' | 'expired' | 'unavailable';

export class AccountError extends Error {
  kind: AccountFailure;

  constructor(kind: AccountFailure, message: string) {
    super(message);
    this.kind = kind;
  }
}

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

/**
 * A request that failed before any answer came back, tried once more shortly after. The first
 * request after the app starts or the radio wakes can fail on its own. A request that got an
 * answer, even an error, is never repeated.
 */
export async function connectWithRetry(
  fetchFn: Fetch,
  url: string,
  init: RequestInit,
  { retry = true, delayMs = 700, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) }: { retry?: boolean; delayMs?: number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<Response> {
  try {
    return await fetchFn(url, init);
  } catch (error) {
    if (!retry || init.signal?.aborted) throw error;
    await sleep(delayMs);
    return fetchFn(url, init);
  }
}

const UNREACHABLE = 'The client could not reach its service. Check your connection and try again.';

/** Local development has no team code and needs no headers. */
function headers(account: Account, extra: Record<string, string> = {}): Record<string, string> {
  return {
    ...(account.teamCode ? { authorization: `Bearer ${account.teamCode}` } : {}),
    ...(account.blackbaud ? { 'x-talon-blackbaud-session': account.blackbaud.session } : {}),
    ...extra,
  };
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
  try {
    const value: unknown = await response.json();
    return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** One sign-in step. The service's own messages are safe to show: they never echo input. */
async function signInCall(
  fetchFn: Fetch,
  base: string,
  teamCode: string,
  step: 'start' | 'finish' | 'renew',
  body: Record<string, string>,
): Promise<Record<string, unknown>> {
  let response: Response;
  try {
    response = await connectWithRetry(
      fetchFn,
      `${base}/api/blackbaud/signin/${step}`,
      {
        method: 'POST',
        headers: headers({ teamCode }, { 'content-type': 'application/json' }),
        body: JSON.stringify(body),
      },
      // The address from a finished sign-in works once, so that step is never sent twice.
      { retry: step !== 'finish' },
    );
  } catch {
    throw new AccountError('unavailable', UNREACHABLE);
  }
  const data = await readJson(response);
  const message = typeof data.error === 'string' ? data.error : undefined;
  if (response.ok) return data;
  if (response.status === 401 && message === 'unauthorized') {
    throw new AccountError('bad-code', 'That team code was not accepted.');
  }
  if (response.status === 401) {
    throw new AccountError('expired', message ?? 'The Blackbaud sign-in has expired. Sign in again.');
  }
  if (response.status === 400) {
    throw new AccountError('bad-request', message ?? 'That did not look right. Try again.');
  }
  if (response.status === 429) throw new AccountError('unavailable', message ?? UNREACHABLE);
  throw new AccountError('unavailable', message ?? "Blackbaud didn't accept that. Start the sign-in again.");
}

const text = (data: Record<string, unknown>, key: string) => {
  const value = data[key];
  if (typeof value !== 'string' || !value) {
    throw new AccountError('unavailable', 'The sign-in service sent an unexpected answer.');
  }
  return value;
};

export async function startSignIn(fetchFn: Fetch, base: string, teamCode: string, username: string) {
  const data = await signInCall(fetchFn, base, teamCode, 'start', { username });
  return { url: text(data, 'url'), attempt: text(data, 'attempt') };
}

function blackbaud(data: Record<string, unknown>): Blackbaud {
  return { session: text(data, 'session'), renewal: text(data, 'renewal'), instance: text(data, 'instance') };
}

export async function finishSignIn(
  fetchFn: Fetch,
  base: string,
  teamCode: string,
  attempt: string,
  callback: string,
): Promise<Blackbaud> {
  return blackbaud(await signInCall(fetchFn, base, teamCode, 'finish', { attempt, callback }));
}

export async function renewSignIn(
  fetchFn: Fetch,
  base: string,
  teamCode: string,
  renewal: string,
): Promise<Blackbaud> {
  return blackbaud(await signInCall(fetchFn, base, teamCode, 'renew', { renewal }));
}

export async function getSnapshot(
  fetchFn: Fetch,
  base: string,
  account: Account,
  signal?: AbortSignal,
): Promise<Snapshot> {
  const response = await connectWithRetry(fetchFn, `${base}/api/snapshot`, { headers: headers(account), signal });
  if (response.status === 401) throw new AccountError('bad-code', 'That team code was not accepted.');
  if (!response.ok) throw new AccountError('unavailable', `Gateway answered ${response.status}`);
  return readSnapshot(await response.json());
}

/**
 * Reads the snapshot. If Blackbaud refused the session, trade the renewal for a new one and
 * read once more. The new sign-in is handed to `onAccount` and awaited before it is used, so
 * the caller can save it first: the service rotates the renewal on every use, and a rotated
 * renewal that was never saved can't be traded again.
 *
 * When the renewal is refused too, the saved sign-in is left alone (the student's records stay
 * on screen) and `onExpired` is told, so the app can sign in again without losing anything.
 * The first read is returned either way.
 */
export async function loadSnapshot(
  fetchFn: Fetch,
  base: string,
  account: Account,
  onAccount: (next: Account) => unknown,
  signal?: AbortSignal,
  { onExpired }: { onExpired?: () => void } = {},
): Promise<Snapshot> {
  const first = await getSnapshot(fetchFn, base, account, signal);
  const refused = first.sources.some((s) => s.id === 'corvus' && !s.ok && s.reason === 'permission');
  if (!refused || !account.blackbaud) return first;
  let next: Account;
  try {
    const renewed = await renewSignIn(fetchFn, base, account.teamCode, account.blackbaud.renewal);
    next = { ...account, blackbaud: renewed };
  } catch (error) {
    if (error instanceof AccountError && error.kind === 'expired') onExpired?.();
    return first;
  }
  await onAccount(next);
  try {
    return await getSnapshot(fetchFn, base, next, signal);
  } catch {
    // The new session is saved. A failed second read is only a failed read.
    return first;
  }
}

/** What a teacher posted with one assignment. The homework list leaves this out. */
export type AssignmentContent = { instructions?: string; resources?: string[]; files?: { id: string; name: string }[] };

export async function getAssignment(
  fetchFn: Fetch,
  base: string,
  account: Account,
  id: string,
  signal?: AbortSignal,
): Promise<AssignmentContent> {
  const response = await connectWithRetry(fetchFn, `${base}/api/blackbaud/assignment`, {
    method: 'POST',
    headers: headers(account, { 'content-type': 'application/json' }),
    body: JSON.stringify({ id }),
    signal,
  });
  const data = await readJson(response);
  if (response.status === 401 || response.status === 403) throw new AccountError('expired', 'The Blackbaud sign-in has expired. Sign in again.');
  if (!response.ok) throw new AccountError('unavailable', `Gateway answered ${response.status}`);
  return {
    ...(typeof data.instructions === 'string' ? { instructions: data.instructions } : {}),
    ...(Array.isArray(data.resources) ? { resources: data.resources.filter((name): name is string => typeof name === 'string') } : {}),
    ...(Array.isArray(data.files)
      ? { files: data.files.flatMap((file: any) => typeof file?.id === 'string' && typeof file.name === 'string' ? [{ id: file.id, name: file.name }] : []) }
      : {}),
  };
}

/** The bytes of one attached file, or nothing if the school has no file it can send. */
export async function getFile(
  fetchFn: Fetch,
  base: string,
  account: Account,
  id: string,
  signal?: AbortSignal,
): Promise<Uint8Array | undefined> {
  const response = await connectWithRetry(fetchFn, `${base}/api/blackbaud/file`, {
    method: 'POST',
    headers: headers(account, { 'content-type': 'application/json' }),
    body: JSON.stringify({ id }),
    signal,
  });
  if (response.ok) return new Uint8Array(await response.arrayBuffer());
  if (response.status === 401 || response.status === 403) throw new AccountError('expired', 'The Blackbaud sign-in has expired. Sign in again.');
  if (response.status === 422) return undefined;
  throw new AccountError('unavailable', `Gateway answered ${response.status}`);
}

/** The address the app talks to is local when it points at this computer. */
export const isLocalGateway = (base: string) => /^https?:\/\/(127\.0\.0\.1|localhost)(:|\/|$)/.test(base);

const CALLBACK = /^https:\/\/sts\.sky\.blackbaud\.com\/azureadb2c\/v2\/callback\/bbid\/?\?([^#]*)/i;

/** Blackbaud's sign-in callback, the address that holds the single-use code. */
export function isBlackbaudCallback(url: string) {
  const match = CALLBACK.exec(url.trim());
  if (!match) return false;
  const keys = match[1].split('&').map((pair) => pair.split('=')[0]);
  return keys.includes('state') && keys.includes('code');
}

/** Google's refusal page for a sign-in it won't run in an embedded browser. */
export function isGoogleBlock(url: string) {
  return (
    /^https:\/\/accounts\.google\.com\/(signin\/(oauth\/error|rejected)|v3\/signin\/rejected)/i.test(url) ||
    /disallowed_useragent/i.test(url)
  );
}

export type Progress = 'not-started' | 'in-progress' | 'completed';

export async function updateAssignmentProgress(
  fetchFn: Fetch,
  base: string,
  account: Account,
  id: string,
  progress: Progress,
  expectedProgress?: Progress,
  signal?: AbortSignal,
): Promise<{ progress: Progress }> {
  let response: Response;
  try {
    response = await connectWithRetry(fetchFn, `${base}/api/blackbaud/assignment`, {
      method: 'POST',
      headers: headers(account, { 'content-type': 'application/json' }),
      body: JSON.stringify({ id, progress, ...(expectedProgress ? { expectedProgress } : {}) }),
      signal,
    }, { retry: false });
  } catch {
    throw new AccountError('unavailable', UNREACHABLE);
  }
  const data = await readJson(response);
  const message = typeof data.error === 'string' ? data.error : undefined;
  if (response.ok) {
    const value = data.progress;
    if (value === 'not-started' || value === 'in-progress' || value === 'completed') return { progress: value };
    throw new AccountError('unavailable', 'The assignment service sent an unexpected answer.');
  }
  if (response.status === 401 && message === 'unauthorized') throw new AccountError('bad-code', 'That team code was not accepted.');
  if (response.status === 401) throw new AccountError('expired', message ?? 'The Blackbaud sign-in has expired. Sign in again.');
  if (response.status === 400 || response.status === 403 || response.status === 404 || response.status === 409 || response.status === 501) {
    throw new AccountError('bad-request', message ?? 'The assignment could not be updated.');
  }
  throw new AccountError('unavailable', message ?? 'The assignment service is unavailable. Try again.');
}

