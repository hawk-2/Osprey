import assert from 'node:assert/strict';
import { test } from 'bun:test';
import { keepCached, readSnapshot, staleSources, withProgress, type Snapshot, type Assignment } from '../src/snapshot.ts';
const work = (id: string, date?: string, time?: string, status: Assignment['status'] = 'open'): Assignment => ({id, title: id, course: 'C', source: 'School', status, due: date ? { date, time } : undefined});
test('a failed source keeps the work already cached for it', () => {
  const item = (id: string) => ({ ...work(id), id });
  const before: Snapshot = {
    sources: [{ id: 'merlin', name: 'Google Classroom', ok: true, syncedAt: 'earlier' }],
    assignments: [item('merlin:1'), item('corvus:1')],
    announcements: [{ id: 'merlin:n', course: 'C', text: 't' }],
  };
  // The adapter restarted, so it has nothing for the source that is down.
  const after: Snapshot = {
    sources: [
      { id: 'merlin', name: 'Google Classroom', ok: false, reason: 'unavailable' },
      { id: 'corvus', name: 'Blackbaud', ok: true, syncedAt: 'now' },
    ],
    assignments: [item('corvus:2')],
    announcements: [],
  };
  const merged = keepCached(before, after);
  assert.deepEqual(merged.assignments.map((a) => a.id), ['corvus:2', 'merlin:1']);
  assert.deepEqual(merged.announcements.map((a) => a.id), ['merlin:n']);
  assert.equal(merged.sources[0].syncedAt, 'earlier');
  assert.equal(keepCached(null, after), after);
});

const reply = (extra: Record<string, unknown> = {}) => ({
  sources: [{ id: 'corvus', name: 'Blackbaud', ok: true }],
  assignments: [{ ...work('corvus:1'), ...extra }],
  announcements: [],
});

test('a snapshot without topics, grades or materials reads exactly as before', () => {
  const old = reply();
  assert.deepEqual(readSnapshot(old), old);
  assert.equal('materials' in readSnapshot(old), false);
  assert.equal(readSnapshot(null), null);
});

test('topic, grade and submitted work are read, and bad shapes are dropped', () => {
  const full = readSnapshot(reply({ topic: 'Motion', grade: { display: '12/10', feedback: 'Nice work.' }, submittedText: 'My answer.' }));
  const a = full.assignments[0];
  assert.deepEqual([a.topic, a.grade, a.submittedText], ['Motion', { display: '12/10', feedback: 'Nice work.' }, 'My answer.']);
  const bad = readSnapshot(reply({ topic: 7, grade: 'A', submittedText: { x: 1 } })).assignments[0];
  assert.equal('topic' in bad || 'grade' in bad || 'submittedText' in bad, false);
  const half = readSnapshot(reply({ grade: { display: 5, feedback: 'Only this.' } })).assignments[0];
  assert.deepEqual(half.grade, { feedback: 'Only this.' });
  const empty = readSnapshot(reply({ grade: { display: ' ', feedback: '' }, topic: '  ' })).assignments[0];
  assert.equal('grade' in empty || 'topic' in empty, false);
});

test('long text is cut to the bounds the gateway uses', () => {
  const a = readSnapshot(reply({ topic: 't'.repeat(500), grade: { display: 'd'.repeat(200), feedback: 'f'.repeat(5000) }, submittedText: 's'.repeat(5000) })).assignments[0];
  assert.deepEqual([a.topic?.length, a.grade?.display?.length, a.grade?.feedback?.length, a.submittedText?.length], [120, 40, 1000, 1500]);
});

test('materials are read, and records without an id, class or title are dropped', () => {
  const snap = readSnapshot({
    ...reply(),
    materials: [
      { id: 'corvus:m1', course: 'Physics', title: 'Notes', topic: 'Motion', text: 'Velocity.' },
      { id: 'corvus:m2', course: 'Physics', title: 'Worksheet' },
      { id: 'corvus:m3', course: 'Physics' },
      { course: 'Physics', title: 'No id' },
      'nonsense',
      null,
    ],
  });
  assert.deepEqual(snap.materials, [
    { id: 'corvus:m1', course: 'Physics', title: 'Notes', topic: 'Motion', text: 'Velocity.' },
    { id: 'corvus:m2', course: 'Physics', title: 'Worksheet' },
  ]);
  assert.equal(readSnapshot({ ...reply(), materials: 'x' }).materials, undefined);
});

test('materials from a source that failed are kept like its assignments', () => {
  const m = (id: string) => ({ id, course: 'C', title: id });
  const before: Snapshot = {
    sources: [{ id: 'merlin', name: 'Google Classroom', ok: true }],
    assignments: [work('merlin:1')],
    announcements: [],
    materials: [m('merlin:m1'), m('corvus:m1')],
  };
  const after: Snapshot = {
    sources: [
      { id: 'merlin', name: 'Google Classroom', ok: false, reason: 'unavailable' },
      { id: 'corvus', name: 'Blackbaud', ok: true },
    ],
    assignments: [work('corvus:2')],
    announcements: [],
    materials: [m('corvus:m2')],
  };
  assert.deepEqual(keepCached(before, after).materials?.map((x) => x.id), ['corvus:m2', 'merlin:m1']);
  assert.deepEqual(keepCached({ ...before, materials: undefined }, { ...after, materials: undefined }).materials, []);
});

test('progress and the student-assignment flag are read, and bad values are dropped', () => {
  const good = readSnapshot(reply({ progress: 'in-progress', hasStudentAssignment: true })).assignments[0];
  assert.deepEqual([good.progress, good.hasStudentAssignment], ['in-progress', true]);
  const bad = readSnapshot(reply({ progress: 'done', hasStudentAssignment: 'yes' })).assignments[0];
  assert.equal('progress' in bad || 'hasStudentAssignment' in bad, false);
});

test('a progress change sets the status the gateway would derive', () => {
  const list = [work('corvus:1'), work('corvus:2', undefined, undefined, 'returned'), work('merlin:3')];
  const done = withProgress(list, 'corvus:1', 'completed');
  assert.deepEqual([done[0].progress, done[0].status], ['completed', 'submitted']);
  const reopened = withProgress(done, 'corvus:1', 'in-progress');
  assert.deepEqual([reopened[0].progress, reopened[0].status], ['in-progress', 'open']);
  // Returned work stays returned, and other records are untouched.
  const returned = withProgress(list, 'corvus:2', 'completed');
  assert.deepEqual([returned[1].progress, returned[1].status], ['completed', 'returned']);
  assert.equal(returned[0], list[0]);
  assert.equal(returned[2], list[2]);
});
