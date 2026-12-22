export type Due = {
  /** Local calendar date, YYYY-MM-DD. */
  date: string;
  /** Local 24-hour time, HH:MM. Absent when the source gives no time. */
  time?: string;
};

/** What the teacher gave back for one assignment. Either part may be missing. */
export type AssignmentGrade = {
  /** The grade as the school shows it, such as "12/10" or "B+". */
  display?: string;
  /** The teacher's comment, as plain text. */
  feedback?: string;
};

/** A student's own progress on a Blackbaud assignment. */
export type AssignmentProgress = 'not-started' | 'in-progress' | 'completed';

export type Assignment = {
  id: string;
  title: string;
  course: string;
  source: string;
  status: 'open' | 'submitted' | 'returned';
  points?: number;
  resources?: string[];
  due?: Due;
  instructions?: string;
  /** The assignment's page on its platform. */
  url?: string;
  /** The unit the teacher filed it under. */
  topic?: string;
  grade?: AssignmentGrade;
  /** The student's own latest submission, as plain text. */
  submittedText?: string;
  /** Blackbaud only: where the student says they are with the work. */
  progress?: AssignmentProgress;
  /** Blackbaud only: true when the student can change `progress`. */
  hasStudentAssignment?: boolean;
};

/** A reading, handout or link the teacher shared with a class. */
export type Material = { id: string; course: string; title: string; topic?: string; text?: string };

export type Announcement = { id: string; course: string; text: string; postedAt?: string };


export type AssignmentCapabilities = { readAssignment?: boolean; readProgress?: boolean; updateProgress?: boolean };

export type SourceStatus = {
  id: string;
  name: string;
  ok: boolean;
  reason?: 'permission' | 'unavailable';
  /** ISO time of the last successful read. */
  syncedAt?: string;
  capabilities?: AssignmentCapabilities;
};

export type Snapshot = {
  sources: SourceStatus[];
  assignments: Assignment[];
  announcements: Announcement[];
  /** Absent from a gateway that doesn't send class materials yet. */
  materials?: Material[];
};

export const staleSources = (sources: SourceStatus[]) => sources.filter((s) => !s.ok);

/**
 * Applies a new read without losing work from a source that failed: a missing
 * record there says nothing about whether the work still exists.
 */
export function keepCached(before: Snapshot | null, after: Snapshot): Snapshot {
  if (!before) return after;
  const lost = after.sources.filter(
    (s) => !s.ok && !after.assignments.some((a) => a.id.startsWith(`${s.id}:`)),
  );
  const fromLost = <T extends { id: string }>(items: T[]) =>
    items.filter((item) => lost.some((s) => item.id.startsWith(`${s.id}:`)));
  return {
    sources: after.sources.map((s) => ({
      ...s,
      syncedAt: s.syncedAt ?? before.sources.find((b) => b.id === s.id)?.syncedAt,
    })),
    assignments: [...after.assignments, ...fromLost(before.assignments)],
    announcements: [...after.announcements, ...fromLost(before.announcements)],
    materials: [...(after.materials ?? []), ...fromLost(before.materials ?? [])],
  };
}

// The same bounds the gateway applies. An older or odd reply can't push more than this through.
const TOPIC_MAX = 120;
const GRADE_MAX = 40;
const FEEDBACK_MAX = 1000;
const TEXT_MAX = 1500;
const MATERIALS_MAX = 300;

const text = (value: unknown, limit: number) =>
  typeof value === 'string' && value.trim() ? value.trim().slice(0, limit) : undefined;

function readGrade(value: unknown): AssignmentGrade | undefined {
  const raw = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
  const display = text(raw.display, GRADE_MAX);
  const feedback = text(raw.feedback, FEEDBACK_MAX);
  return display || feedback ? { ...(display ? { display } : {}), ...(feedback ? { feedback } : {}) } : undefined;
}

const PROGRESS: readonly unknown[] = ['not-started', 'in-progress', 'completed'];

function readAssignment(value: Assignment): Assignment {
  const { topic, grade, submittedText, progress, hasStudentAssignment, ...rest } = value as Assignment &
    Record<string, unknown>;
  const clean = {
    topic: text(topic, TOPIC_MAX),
    grade: readGrade(grade),
    submittedText: text(submittedText, TEXT_MAX),
    progress: PROGRESS.includes(progress) ? progress : undefined,
    hasStudentAssignment: typeof hasStudentAssignment === 'boolean' ? hasStudentAssignment : undefined,
  };
  return { ...rest, ...Object.fromEntries(Object.entries(clean).filter(([, v]) => v !== undefined)) } as Assignment;
}

function readMaterial(value: unknown): Material[] {
  const raw = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
  const { id, course } = raw;
  const title = text(raw.title, 120);
  if (typeof id !== 'string' || !id || typeof course !== 'string' || !title) return [];
  const topic = text(raw.topic, TOPIC_MAX);
  const body = text(raw.text, TEXT_MAX);
  return [{ id, course, title, ...(topic ? { topic } : {}), ...(body ? { text: body } : {}) }];
}

/**
 * One assignment with a new progress, and the status the gateway would derive from it: completed
 * is submitted, anything else is open, and returned work stays returned.
 */
export function withProgress(list: Assignment[], id: string, progress: AssignmentProgress): Assignment[] {
  return list.map((a) =>
    a.id === id
      ? {
          ...a,
          progress,
          status: a.status === 'returned' ? 'returned' : progress === 'completed' ? 'submitted' : 'open',
        }
      : a,
  );
}

/**
 * Takes the gateway's JSON as a snapshot. Topics, grades, submitted work, progress and materials are optional
 * and checked here; everything else is passed through as it always was.
 */
export function readSnapshot(value: unknown): Snapshot {
  if (!value || typeof value !== 'object') return value as Snapshot;
  const raw = value as Snapshot;
  const { materials, ...rest } = raw;
  return {
    ...rest,
    ...(Array.isArray(raw.assignments) ? { assignments: raw.assignments.map(readAssignment) } : {}),
    ...(Array.isArray(materials) ? { materials: materials.flatMap(readMaterial).slice(0, MATERIALS_MAX) } : {}),
  };
}
