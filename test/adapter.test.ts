import { test } from 'bun:test';
import assert from 'node:assert/strict';
import { createFileRegistry, fromBinary, fromJson, toBinary, toJson } from '@bufbuild/protobuf';
import type { JsonValue } from '@bufbuild/protobuf';
import { FileDescriptorSetSchema } from '@bufbuild/protobuf/wkt';
import { base64Decode } from '@bufbuild/protobuf/wire';
import schema from '../src/schema.generated.mjs';
import { authorization, profiledAuthorization, readAdapter, readBrowser, toSnapshot, assignmentOperation, assignmentCapabilities } from '../src/index.ts';

const registry = createFileRegistry(fromBinary(FileDescriptorSetSchema, base64Decode(schema)));
const ref = (id: string) => ({ resource_id: id });
const meta = (id: string) => ({ ref: ref(id) });

test('adapter decodes pages, falls back to section lists and keeps optional data optional', async () => {
  const seen: string[] = [];
  const assignmentPages: unknown[] = [];
  const result = await readAdapter(async (path, bytes, rpc) => {
    const method = path.split('/').at(-1)!;
    const input = toJson(rpc.input, fromBinary(rpc.input, bytes), { useProtoFieldName: true }) as any;
    seen.push(method);
    if (method === 'ListAssignments') assignmentPages.push(input.page);
    let response: any = {};
    if (method === 'ListSections') response = { sections: [{ metadata: meta('s'), title: 'Math' }] };
    if (method === 'ListAssignments') response = input.page?.page_token ? {} : { assignments: [{ metadata: meta('a'), section: ref('s'), title: 'Task', due_at: '2026-01-02T00:00:00Z' }], page: { next_page_token: 'next' } };
    if (method === 'ListTopics' && !input.section) throw Object.assign(new Error('section required'), { code: 3 });
    if (method === 'ListTopics') response = { topics: [{ metadata: meta('t'), section: ref('s'), title: 'Unit' }] };
    if (method === 'ListMaterials' || method === 'ListGrades') throw Object.assign(new Error('refused'), { code: 7 });
    if (method === 'ListSubmissions' || method === 'ListAnnouncements') throw Object.assign(new Error('unsupported'), { code: 12 });
    return toBinary(rpc.output, fromJson(rpc.output, response));
  }, { id: 'sample', name: 'School' }, 'UTC');
  assert.equal(result.assignments[0].topic, 'Unit');
  assert.equal(result.assignments[0].due?.date, '2026-01-02');
  assert.deepEqual(assignmentPages, [{ page_size: 100 }, { page_size: 100, page_token: 'next' }]);
  assert.equal(seen.filter(x => x === 'ListTopics').length, 2);
  assert.deepEqual(result.materials, []);
});

test('adapter rejects repeated tokens and propagates required failures', async () => {
  await assert.rejects(readAdapter(async (path, _bytes, rpc) => {
    if (path.endsWith('ListAssignments')) return toBinary(rpc.output, fromJson(rpc.output, { page: { next_page_token: 'same' } }));
    return toBinary(rpc.output, fromJson(rpc.output, {}));
  }, { id: 'x', name: 'X' }, 'UTC'), /Repeated page token/);
});

test('authorization uses the supplied instance and rejects missing or malformed credentials', () => {
  const encoded = authorization('corvus', 'sample-token', 'sampleschool').slice(7);
  const auth = registry.getMessage('lmspec.common.v1.AuthorizationPackage')!;
  const decoded = toJson(auth, fromBinary(auth, base64Decode(encoded))) as any;
  assert.equal(decoded.instanceId, 'sampleschool');
  assert.throws(() => authorization('corvus', 'token', ''), /Instance/);
  assert.throws(() => authorization('corvus', 'bad token', 'school'), /credential/);
});

test('browser uses injected fetch and rejects remote plaintext', async () => {
  let count = 0;
  const paths: string[] = [];
  const fetchFn = async (_input: URL | RequestInfo, init?: RequestInit) => {
    count++;
    paths.push(new URL(String(_input)).pathname);
    assert.match(new Headers(init?.headers).get('content-type') ?? '', /^application\/grpc-web/);
    assert.match(new Headers(init?.headers).get('authorization') ?? '', /^LMSpec /);
    const trailer = new TextEncoder().encode('grpc-status: 0\r\n');
    const bytes = new Uint8Array(10 + trailer.length); bytes[5] = 128; bytes[9] = trailer.length; bytes.set(trailer, 10);
    return new Response(bytes, { headers: { 'content-type': 'application/grpc-web+proto' } });
  };
  const records = await readBrowser({ id: 'merlin', name: 'School', instance: 'sampleschool' }, 'https://example.invalid', 'token', { fetch: fetchFn, timezone: 'UTC' });
  assert.deepEqual(records, { assignments: [], announcements: [], materials: [] });
  assert.equal(count, 9);
  assert.equal(paths[0], '/lmspec.academic.v1.AcademicService/ListSections');
  await assert.rejects(readBrowser({ id: 'merlin', name: 'School', instance: 'sampleschool' }, 'http://example.invalid', 'token', { fetch: fetchFn }), /HTTPS required/);
});

test('mapper combines string timestamps, zero grades, resources and safe provider links', () => {
  const raw = { sections: [{ metadata: meta('s'), title: 'Math' }], assignments: [{ metadata: { ...meta('a'), web_url: 'https://school.invalid/a' }, section: ref('s'), title: 'Task', due_at: '2026-01-02T01:00:00Z', instructions: { blocks: [{ file: { filename: 'work.pdf' } }] } }], studentAssignments: [], submissions: [], announcements: [{ metadata: meta('n'), title: 'News', published_at: '2026-01-01T00:00:00Z' }], student: 'me', grades: [{ student: ref('me'), assignment: ref('a'), value: { points: { maximum: 10 } }, status: 'GRADE_STATUS_PUBLISHED' }] };
  const mapped = toSnapshot(raw, { id: 'corvus', name: 'School' }, 'UTC');
  assert.deepEqual(mapped.assignments[0].grade, { display: '0/10' });
  assert.deepEqual(mapped.assignments[0].resources, ['work.pdf']);
  assert.equal(mapped.assignments[0].url, 'https://school.invalid/a');
  assert.equal(mapped.announcements[0].postedAt, '2026-01-01T00:00:00.000Z');
  const noUrl = toSnapshot({ ...raw, assignments: [{ ...raw.assignments[0], metadata: meta('a') }] }, { id: 'corvus', name: 'School' }, 'UTC');
  assert.equal(noUrl.assignments[0].url, undefined);
});

test('assignment operations honor capabilities and optimistic progress checks', async () => {
  const progressPath = 'lmspec.classroom.v1.ClassroomService/GetStudentAssignment';
  const updatePath = 'lmspec.classroom.v1.ClassroomService/UpdateStudentProgress';
  const provider = async () => ({ capabilities: { methods: [progressPath, updatePath].map(method => ({ method, support: 'SUPPORT_LEVEL_FULL', authorization: 'AUTHORIZATION_STATUS_ALLOWED', writable_fields: { paths: ['progress'] } })) } });
  assert.equal((await assignmentCapabilities(provider)).updateProgress, true);
  const calls: string[] = [];
  const call = async (method: string) => { calls.push(method); return { student_assignment: { metadata: meta('student'), progress: method === 'UpdateStudentProgress' ? 'PROGRESS_STATUS_COMPLETED' : 'PROGRESS_STATUS_IN_PROGRESS' } }; };
  const conflict = await assignmentOperation({ id: 'corvus:a', instance: 'sampleschool', provider, call, progress: 'completed', expectedProgress: 'not-started' });
  assert.equal(conflict.status, 409);
  assert.deepEqual(calls, ['GetStudentAssignment']);
  const updated = await assignmentOperation({ id: 'corvus:a', instance: 'sampleschool', provider, call, progress: 'completed', expectedProgress: 'in-progress' });
  assert.deepEqual(updated.body, { progress: 'completed' });
  assert.deepEqual(await assignmentCapabilities(async () => { throw new Error('offline'); }), { readAssignment: false, readProgress: false, updateProgress: false });
});

// The native adapter still exercises the descriptor's binary wire format through an injected unary transport.
test('adapter reads student topics, materials and grades, and tolerates unsupported extras', async () => {
  const read = (full: boolean) => readAdapter(async (path, _bytes, rpc) => {
    const method = path.split('/').at(-1)!;
    if (!full && ['GetCurrentUser', 'ListTopics', 'ListMaterials', 'ListGrades'].includes(method)) {
      throw Object.assign(new Error('unavailable'), { code: ['ListMaterials', 'ListGrades'].includes(method) ? 7 : 12 });
    }
    const responses: Record<string, JsonValue> = {
      ListSections: { sections: [{ metadata: meta('s'), title: 'Physics' }] },
      ListAssignments: { assignments: [{ metadata: meta('a'), section: ref('s'), title: 'Lab', topic: ref('t') }] },
      GetCurrentUser: { user: { metadata: meta('me') } },
      ListTopics: { topics: [{ metadata: meta('t'), section: ref('s'), title: 'Energy' }] },
      ListMaterials: { materials: [{ metadata: meta('m'), section: ref('s'), title: 'Reading', topic: ref('t') }] },
      ListGrades: { grades: [
        { student: ref('me'), assignment: ref('a'), status: 'GRADE_STATUS_PUBLISHED', display_value: 'A', graded_at: '1970-01-01T00:00:05Z' },
        { student: ref('other'), assignment: ref('a'), status: 'GRADE_STATUS_PUBLISHED', display_value: 'F', graded_at: '1970-01-01T00:00:09Z' },
      ] },
    };
    return toBinary(rpc.output, fromJson(rpc.output, responses[method] ?? {}));
  }, { id: 'corvus', name: 'Blackbaud', instance: 'sampleschool' }, 'UTC');

  const full = await read(true);
  assert.equal(full.assignments[0].topic, 'Energy');
  assert.deepEqual(full.assignments[0].grade, { display: 'A' });
  assert.deepEqual(full.materials, [{ id: 'corvus:m', course: 'Physics', title: 'Reading', topic: 'Energy' }]);
  const bare = await read(false);
  assert.equal(bare.assignments[0].title, 'Lab');
  assert.equal(bare.assignments[0].topic, undefined);
  assert.equal(bare.assignments[0].grade, undefined);
  assert.deepEqual(bare.materials, []);
});

test('profiled credential matches LMSpec Python and TS fixture', () => {
  const h = profiledAuthorization('school', 'org.lmspec.fixture.v1', 'Alice');
  assert.equal(Buffer.from(h.slice(7), 'base64url').toString('hex'),
    '0a067363686f6f6c2a1e0a156f72672e6c6d737065632e666978747572652e76311205416c696365');
  assert.throws(() => profiledAuthorization('school','unknown','x'));
  assert.throws(() => profiledAuthorization('é'.repeat(65),'org.test.v1','x'));
});

test('incomplete pages never produce a complete snapshot', async () => {
  await assert.rejects(readAdapter(async (_path, _data, rpc) =>
    toBinary(rpc.output, fromJson(rpc.output, { page: { incomplete: true } })),
    { id: 'x', name: 'X' }, 'UTC'), /Incomplete LMSpec result/);
});

test('effective deadline and completion belong to the current student', () => {
  const records = {
    student: 'me', sections: [], announcements: [],
    assignments: [{ metadata: meta('a'), title: 'Task', section: ref('s'), due_at: '2026-01-02T12:00:00Z' }],
    studentAssignments: [
      { assignment: ref('a'), student: ref('me'), effective_due_at: '2026-01-03T12:00:00Z' },
      { assignment: ref('a'), student: ref('other'), progress: 'PROGRESS_STATUS_COMPLETED' },
    ],
    submissions: [{ assignment: ref('a'), author: ref('other'), status: 'SUBMISSION_STATUS_RETURNED' }],
  };
  const snapshot = toSnapshot(records, { id: 'x', name: 'X' }, 'UTC');
  assert.equal(snapshot.assignments[0].status, 'open');
  assert.equal(snapshot.assignments[0].due?.date, '2026-01-03');
});
