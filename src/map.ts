import type { Assignment, Announcement, Material, AssignmentProgress } from './snapshot.ts';
export type MapperSource = { id: string; name: string; instance?: string };
export type RawRecords = { sections: any[]; assignments: any[]; studentAssignments: any[]; submissions: any[]; announcements: any[]; topics?: any[]; materials?: any[]; grades?: any[]; student?: string };
/** Pure functions from LMSpec records to the shapes the app renders. */

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—' };

/** The app renders text only, so markup is removed rather than interpreted. */
const plain = (html: string) =>
  html
    .replace(/<(br|\/p|\/li|\/div|\/h\d)\b[^>]*>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&(#\d+|[a-z]+);/gi, (match, name) =>
      name[0] === '#' ? String.fromCodePoint(Number(name.slice(1))) : (ENTITIES[name] ?? match),
    )
    .replace(/\n{2,}/g, '\n');

const textOf = (content: any) =>
  (content?.blocks ?? [])
    .map((b: any) => {
      if (b.text) return b.text.format === 'TEXT_FORMAT_HTML' ? plain(b.text.body) : b.text.body;
      return b.link?.title ?? b.link?.url ?? '';
    })
    .filter(Boolean)
    .join('\n')
    .trim();

// What the tutor reads of one record. The app keeps the same bounds on what it forwards.
const TEXT_LIMIT = 1500;
const FEEDBACK_LIMIT = 1000;
const DISPLAY_LIMIT = 40;
const MATERIAL_LIMIT = 300;

/** Collapses runs of space and cuts to `limit` characters, ending in an ellipsis when it cut. */
const bounded = (text: unknown, limit: number) => {
  const clean = String(text ?? '').replace(/[ \t]+/g, ' ').replace(/\n{2,}/g, '\n').trim();
  return clean.length > limit ? `${clean.slice(0, limit - 1).trimEnd()}…` : clean;
};

// Protobuf JSON uses RFC 3339 strings, while decoded fixtures use seconds.
const seconds = (timestamp: any) => typeof timestamp === 'string' ? Math.floor(Date.parse(timestamp) / 1000) || 0 : Number(timestamp?.seconds ?? 0);

/** The record with the latest time; a tie goes to the one listed last. */
const latest = (records: any[], time: (record: any) => number): any =>
  records.reduce((best: any, next: any) => (!best || time(next) >= time(best) ? next : best), undefined);

const trim = (value: number) => (Number.isInteger(value) ? String(value) : String(Math.round(value * 100) / 100));

/** A grade as a short label: the provider's own, else built from the value it carries. */
function gradeDisplay(grade: any) {
  const own = grade.display_value?.trim();
  if (own) return bounded(own, DISPLAY_LIMIT);
  if (grade.status === 'GRADE_STATUS_EXEMPT') return 'Exempt';
  const value = grade.value;
  if (!value) return undefined;
  if (value.points) {
    // Protobuf JSON omits an earned score of zero.
    const { earned = 0, maximum } = value.points;
    return Number.isFinite(maximum) ? `${trim(earned)}/${trim(maximum)}` : `${trim(earned)} points`;
  }
  if (Number.isFinite(value.percentage)) return `${trim(value.percentage)}%`;
  if (value.textual?.trim()) return bounded(value.textual, DISPLAY_LIMIT);
  if (typeof value.passed === 'boolean') return value.passed ? 'Passed' : 'Not passed';
  return undefined;
}

// A grade the teacher hasn't released isn't the student's to see yet, so it never leaves here.
const HIDDEN_GRADES = new Set(['GRADE_STATUS_PENDING', 'GRADE_STATUS_DRAFT', 'GRADE_STATUS_WITHHELD']);

function gradeOf(grade: any) {
  if (!grade || HIDDEN_GRADES.has(grade.status)) return undefined;
  const display = gradeDisplay(grade);
  const feedback = bounded(textOf(grade.feedback), FEEDBACK_LIMIT);
  return display || feedback ? { ...(display ? { display } : {}), ...(feedback ? { feedback } : {}) } : undefined;
}

// A draft or a withdrawn attempt isn't something the student handed in.
const NOT_HANDED_IN = new Set(['SUBMISSION_STATUS_DRAFT', 'SUBMISSION_STATUS_WITHDRAWN']);

/** The student's own latest handed-in text for each assignment, by assignment id. */
function submittedTexts(submissions: any[]) {
  const by = new Map();
  for (const s of submissions) {
    if (NOT_HANDED_IN.has(s.status) || !textOf(s.content)) continue;
    const id = idOf(s.assignment);
    const time = (x: any) => seconds(x.submitted_at);
    by.set(id, latest([by.get(id), s].filter(Boolean), time));
  }
  return new Map([...by].map(([id, s]) => [id, bounded(textOf(s.content), TEXT_LIMIT)]));
}

function materialText(material: any) {
  const blocks = material.content?.blocks ?? [];
  const files = blocks.flatMap((b: any) => (b.file?.filename ? [b.file.filename] : []));
  const text = blocks
    .flatMap((b: any) => {
      if (b.text) return [b.text.format === 'TEXT_FORMAT_HTML' ? plain(b.text.body) : b.text.body];
      const title = b.link?.title ?? b.link?.url;
      return title && title !== material.title ? [title] : [];
    })
    .join('\n')
    .trim();
  return bounded([text, files.length ? `Files: ${files.join(', ')}` : ''].filter(Boolean).join('\n'), TEXT_LIMIT);
}

export const readProgress = (progress: unknown): AssignmentProgress | undefined => ({
  PROGRESS_STATUS_NOT_STARTED: 'not-started',
  PROGRESS_STATUS_IN_PROGRESS: 'in-progress',
  PROGRESS_STATUS_COMPLETED: 'completed',
} as Record<string, AssignmentProgress>)[String(progress)];

export function assignmentContent(assignment: any) {
  const blocks = assignment.instructions?.blocks ?? [];
  return {
    instructions: textOf(assignment.instructions) || undefined,
    resources: blocks.flatMap((block: any) => block.file?.filename ? [block.file.filename] : []),
    files: blocks.flatMap((block: any) => block.file?.filename && idOf(block.file.ref) ? [{ id: idOf(block.file.ref), name: block.file.filename as string }] : []),
  };
}

const idOf = (ref: any): string => ref?.resource_id;

/** A protobuf timestamp as a local date and 24-hour time. */
export function localDue(timestamp: string | { seconds: string | number } | null | undefined, timezone: string) {
  if (!timestamp) return undefined;
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(new Date(typeof timestamp === 'string' ? timestamp : Number(timestamp.seconds) * 1000))
      .map((p) => [p.type, p.value]),
  );
  return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}` };
}

// Only use an explicit HTTPS address supplied by the provider.
const BLACKBAUD_CENTER = '/app/student#studentmyday/assignment-center';

/**
 * Where the assignment lives on its platform. The Blackbaud connector sends no link, so that
 * work points at the school's Assignment Center rather than a guessed page.
 */
function pageUrl(record: any, source: MapperSource): string | undefined {
  const url = record.metadata.web_url;
  if (url) return typeof url === 'string' && url.startsWith('https://') ? url : undefined;
  const school = record.metadata.ref?.instance_id ?? '';
  if (source.id !== 'corvus' || !/^[a-z0-9-]+$/.test(school) || school.includes('fixture')) return undefined;
  return `https://${school}.myschoolapp.com${BLACKBAUD_CENTER}`;
}

/** The topic titles of each class, in the order the provider listed them, without repeats. */
function topicsByClass(raw: RawRecords) {
  const byClass = new Map();
  for (const t of raw.topics ?? []) {
    if (!t.title) continue;
    const id = idOf(t.section);
    byClass.set(id, [...new Set([...(byClass.get(id) ?? []), t.title])]);
  }
  return byClass;
}

/**
 * Open assignments with no topic of their own, grouped by class, for classes with at least two
 * topics. A class with one topic needs no matching (toSnapshot gives it that topic), and a class
 * with none has nothing to match to. Only titles and topic titles are listed: that is all a
 * matcher needs to see.
 */
export function topicGaps(raw: RawRecords) {
  const byClass = topicsByClass(raw);
  const listed = new Set((raw.topics ?? []).filter((t) => t.title).map((t) => `${idOf(t.section)}/${idOf(t.metadata?.ref)}`));
  const done = new Set(raw.studentAssignments.filter((s) => (!s.student || (raw.student && idOf(s.student) === raw.student)) && s.progress === 'PROGRESS_STATUS_COMPLETED').map((s) => idOf(s.assignment)));
  const returned = new Set(raw.submissions.filter((s) => (!s.author || (raw.student && idOf(s.author) === raw.student)) && s.status === 'SUBMISSION_STATUS_RETURNED').map((s) => idOf(s.assignment)));
  const groups = new Map();
  for (const a of raw.assignments) {
    const classId = idOf(a.section);
    const topics = byClass.get(classId);
    const id = idOf(a.metadata.ref);
    if (!topics || topics.length < 2 || !a.title || !id) continue;
    if (done.has(id) || returned.has(id)) continue;
    if (a.topic && listed.has(`${classId}/${idOf(a.topic)}`)) continue;
    const group = groups.get(classId) ?? { classId, topics, assignments: [] };
    group.assignments.push({ id, title: a.title });
    groups.set(classId, group);
  }
  return [...groups.values()];
}

/**
 * `matched(classId, assignmentId)` may give a topic title found by title matching: a string,
 * null for "no topic fits", or undefined when nothing is known yet. An assignment's own topic
 * comes first, then the class's only topic, then a match. A match counts only when it is one of
 * the class's topics.
 */
export function toSnapshot(raw: RawRecords, source: MapperSource, timezone: string, matched?: (classId: string, assignmentId: string) => string | null | undefined): { assignments: Assignment[]; announcements: Announcement[]; materials: Material[] } {
  // Ids are prefixed so two providers can't collide.
  const scoped = (id: string) => `${source.id}:${id}`;
  const courses = new Map(raw.sections.map((s) => [idOf(s.metadata.ref), s.title || 'Class']));
  const studentAssignments = new Map(raw.studentAssignments
    .filter((s) => !s.student || (raw.student && idOf(s.student) === raw.student))
    .map((s) => [idOf(s.assignment), s]));
  const returned = new Set(
    raw.submissions
      .filter((s) => (!s.author || (raw.student && idOf(s.author) === raw.student)) && s.status === 'SUBMISSION_STATUS_RETURNED')
      .map((s) => idOf(s.assignment)),
  );
  // Topics, materials and grades only add detail, so a provider may send none of them.
  // A topic id is only unique within its class, so the class is part of the key.
  const inClass = (section: any, ref: any) => `${idOf(section)}/${idOf(ref)}`;
  const topics = new Map((raw.topics ?? []).filter((t) => t.title).map((t) => [inClass(t.section, t.metadata?.ref), t.title]));
  const classTopics = topicsByClass(raw);
  const guessed = (a: any, id: string) => {
    const own = classTopics.get(idOf(a.section));
    if (own?.length === 1) return own[0];
    const title = matched?.(idOf(a.section), id);
    return typeof title === 'string' && own?.includes(title) ? title : undefined;
  };
  // Grades and handed-in work go only to the student they belong to. When the provider didn't say
  // who is signed in, none are sent: a fixture or a misbehaving adapter could hold other students' rows.
  const mine = (ref: any) => Boolean(raw.student) && idOf(ref) === raw.student;
  const grades = new Map();
  for (const g of (raw.grades ?? []).filter((g) => mine(g.student))) {
    const id = idOf(g.assignment);
    const grade = gradeOf(g);
    if (!id || !grade) continue;
    const time = (x: any) => seconds(x.published_at) || seconds(x.graded_at);
    const best = grades.get(id);
    if (!best || time(g) >= time(best.source)) grades.set(id, { source: g, grade });
  }
  const submitted = submittedTexts(raw.submissions.filter((s) => mine(s.author)));

  const assignments = raw.assignments.map((a) => {
    const id = idOf(a.metadata.ref);
    const studentAssignment = studentAssignments.get(id);
    const topic = (a.topic ? topics.get(inClass(a.section, a.topic)) : undefined) ?? guessed(a, id);
    const grade = grades.get(id)?.grade;
    const work = submitted.get(id);
    const status: Assignment['status'] = returned.has(id)
      ? 'returned'
      : studentAssignment?.progress === 'PROGRESS_STATUS_COMPLETED'
        ? 'submitted'
        : 'open';
    return {
      id: scoped(id),
      title: a.title,
      course: courses.get(idOf(a.section)) ?? 'Class',
      source: source.name,
      status,
      due: localDue(studentAssignment?.effective_due_at ?? a.due_at, timezone),
      ...assignmentContent(a),
      ...(source.id === 'corvus' && studentAssignment ? {
        progress: readProgress(studentAssignment.progress),
        hasStudentAssignment: Boolean(studentAssignment.metadata?.ref),
      } : {}),
      url: pageUrl(a, source),
      ...(topic ? { topic } : {}),
      ...(grade ? { grade } : {}),
      ...(work ? { submittedText: work } : {}),
    };
  });

  const announcements = raw.announcements.map((n) => ({
    id: scoped(idOf(n.metadata.ref)),
    course: courses.get(idOf(n.section)) ?? 'School',
    text: [n.title, textOf(n.content)].filter(Boolean).join(': '),
    ...(n.published_at
      ? { postedAt: new Date(typeof n.published_at === 'string' ? n.published_at : Number(n.published_at.seconds) * 1000).toISOString() }
      : {}),
  }));

  const materials = (raw.materials ?? [])
    .filter((m) => m.published !== false)
    .flatMap((m) => {
      const text = materialText(m);
      const title = bounded(m.title, 120);
      if (!title && !text) return [];
      const topic = m.topic ? topics.get(inClass(m.section, m.topic)) : undefined;
      return [{
        id: scoped(idOf(m.metadata.ref)),
        course: courses.get(idOf(m.section)) ?? 'Class',
        title: title || 'Material',
        ...(topic ? { topic } : {}),
        ...(text ? { text } : {}),
      }];
    })
    .slice(0, MATERIAL_LIMIT);

  return { assignments, announcements, materials };
}

/** Rejects other hosts (DNS rebinding) and other web origins. */
export function allowedRequest({ host, origin }: { host?: string; origin?: string }) {
  const local = /^(localhost|127\.0\.0\.1)(:\d+)?$/;
  if (!local.test(host ?? '')) return false;
  return !origin || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
}

const UNIMPLEMENTED = 12;

/**
 * For lists that only add detail: a provider may not offer them at all. `also` names other
 * status codes that mean the same here, such as a gradebook the student can't open.
 */
export async function optional<T>(read: () => Promise<T[]>, also: number[] = []): Promise<T[]> {
  try {
    return await read();
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && (error.code === UNIMPLEMENTED || (typeof error.code === 'number' && also.includes(error.code)))) return [];
    throw error;
  }
}
