import type { SourceStatus } from './snapshot.ts';

/**
 * Runs one job at a time. A caller that arrives while the job is running gets the running job's
 * answer instead of starting a second one. Two reads at once would spend the same Blackbaud
 * renewal twice, and the service rotates the renewal on every use.
 */
export function singleFlight<T>() {
  let current: Promise<T> | undefined;
  let queued: Promise<T> | undefined;

  const start = (job: () => Promise<T>): Promise<T> => {
    const flight: Promise<T> = job().finally(() => {
      if (current === flight) current = undefined;
    });
    current = flight;
    return flight;
  };

  return {
    /** Joins the running job, or starts `job`. */
    run: (job: () => Promise<T>): Promise<T> => current ?? start(job),
    /**
     * For a caller that changed something and needs a read that began after the change: waits
     * for the running job, then runs `job` once more. Callers that arrive meanwhile share that run.
     */
    runAfter: (job: () => Promise<T>): Promise<T> => {
      if (!current) return start(job);
      if (queued) return queued;
      const next: Promise<T> = current
        .catch(() => undefined)
        .then(() => {
          if (queued === next) queued = undefined;
          return current ?? start(job);
        });
      queued = next;
      return next;
    },
    /** Forgets the running job, so the next call starts a new one. For a changed sign-in. */
    forget: () => {
      current = undefined;
      queued = undefined;
    },
    running: () => current !== undefined,
  };
}

const RETRY_STEPS_MS = [30_000, 60_000, 120_000];
const RETRY_STEADY_MS = 300_000;

/** How long to wait before the next quiet retry: 30 s, 1 min, 2 min, then every 5 min. */
export function retryDelay(failures: number): number {
  const index = Math.max(0, Math.floor(failures));
  return index < RETRY_STEPS_MS.length ? RETRY_STEPS_MS[index] : RETRY_STEADY_MS;
}

/** Records this old are worth a line on Home. Newer ones just wait for the next retry. */
export const OLD_AFTER_MS = 6 * 60 * 60 * 1000;

/** The most recent successful read of any source, as an ISO string. */
export function latestSync(sources: SourceStatus[]): string | undefined {
  let best: { time: number; text: string } | undefined;
  for (const source of sources) {
    const time = source.syncedAt ? Date.parse(source.syncedAt) : NaN;
    if (Number.isFinite(time) && (!best || time > best.time)) best = { time, text: source.syncedAt as string };
  }
  return best?.text;
}

/**
 * When the records on screen are genuinely old: a source that isn't current and last read
 * more than six hours ago. Returns that source's last read, else nothing. A source that just
 * hasn't refreshed yet is not worth telling anyone about.
 */
export function oldRecordsSince(sources: SourceStatus[], now: number): string | undefined {
  let oldest: { time: number; text: string } | undefined;
  for (const source of sources) {
    if (source.ok || !source.syncedAt) continue;
    const time = Date.parse(source.syncedAt);
    if (!Number.isFinite(time) || now - time <= OLD_AFTER_MS) continue;
    if (!oldest || time < oldest.time) oldest = { time, text: source.syncedAt };
  }
  return oldest?.text;
}

/** Whether another read is worth trying soon: a read that failed outright, or a source that was unreachable. */
export function worthRetrying(sources: SourceStatus[], threw: boolean): boolean {
  return threw || sources.some((source) => !source.ok && source.reason !== 'permission');
}

/** A hidden sign-in that has heard nothing from Blackbaud in this long needs a person. */
export const SILENT_SIGN_IN_MS = 30_000;

export type SilentSignInContext = {
  /** The renewal was refused, so the saved sign-in no longer works. */
  needed: boolean;
  /** A silent attempt already ran since the app launched. */
  attempted: boolean;
  /** An attempt is running now. */
  running: boolean;
  username: string;
  appState: string;
  platform: string;
  /** The WebView module exists in this build. */
  canEmbed: boolean;
};

/** One hidden sign-in per launch, only in the foreground, never on the web, only with a username. */
export function mayTrySilentSignIn(context: SilentSignInContext): boolean {
  return (
    context.needed &&
    !context.attempted &&
    !context.running &&
    context.username.trim() !== '' &&
    context.appState === 'active' &&
    context.platform !== 'web' &&
    context.canEmbed
  );
}

/**
 * Whether the student has to act: the silent attempt failed, or it can't run at all because
 * there is no username, no WebView, or no native browser (the web).
 */
export function signInNeeded(
  needed: boolean,
  silent: { attempted: boolean; running: boolean },
  canTry: { username: string; platform: string; canEmbed: boolean },
): boolean {
  if (!needed) return false;
  const unable = canTry.username.trim() === '' || canTry.platform === 'web' || !canTry.canEmbed;
  if (unable) return true;
  return silent.attempted && !silent.running;
}

/** Milliseconds until the next foreground read, or null when reads are paused. */
export function nextRefreshDelay(options: { active: boolean; signedIn: boolean; preview: boolean; needsAuth: boolean; failures: number; lastRead: number; now: number; returning: boolean }): number | null {
  const { active, signedIn, preview, needsAuth, failures, lastRead, now, returning } = options;
  if (!active || !signedIn || preview || needsAuth) return null;
  const elapsed = Math.max(0, now - lastRead);
  if (returning && elapsed > 60_000 && failures === 0) return 0;
  const interval = failures > 0 ? retryDelay(failures - 1) : 300_000;
  return Math.max(0, interval - elapsed);
}
