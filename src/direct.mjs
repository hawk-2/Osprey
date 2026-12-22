import { createFileRegistry, fromBinary, fromJson, toBinary, toJson } from '@bufbuild/protobuf';
import { FileDescriptorSetSchema } from '@bufbuild/protobuf/wkt';
import { base64Decode, base64Encode } from '@bufbuild/protobuf/wire';
import schema from './schema.generated.mjs';
import { optional, toSnapshot } from './map.ts';

const registry = createFileRegistry(fromBinary(FileDescriptorSetSchema, base64Decode(schema)));

const SERVICES = {
  ListSections: 'academic.v1.AcademicService',
  GetCurrentUser: 'academic.v1.AcademicService',
  ListGrades: 'assessment.v1.AssessmentService',
};
const INVALID_ARGUMENT = 3;
const PERMISSION_DENIED = 7;

export async function readAdapter(unary, source, timezone, { workOnly = false } = {}) {
  const rpcOf = (method) => {
    const path = 'lmspec.' + (SERVICES[method] ?? 'classroom.v1.ClassroomService');
    return { path, rpc: registry.getService(path).methods.find((m) => m.name === method) };
  };
  async function call(method, request = {}) {
    const { path, rpc } = rpcOf(method);
    const bytes = await unary('/' + path + '/' + method, toBinary(rpc.input, fromJson(rpc.input, request)), rpc);
    return toJson(rpc.output, fromBinary(rpc.output, bytes), { useProtoFieldName: true });
  }
  async function list(method, field, filter = {}) {
    const rows = [],
      seen = new Set();
    let token;
    do {
      const page = { page_size: 100, ...(token ? { page_token: token } : {}) };
      const data = await call(method, { ...filter, page });
      if (data.page?.incomplete || data.page?.issues?.length)
        throw new Error('Incomplete LMSpec result');
      rows.push(...(data[field] ?? []));
      token = data.page?.next_page_token;
      if (token && seen.has(token)) throw new Error('Repeated page token');
      seen.add(token);
    } while (token);
    return rows;
  }
  const sections = await list('ListSections', 'sections');
  // Some providers only list a kind of record one section at a time.
  async function bySection(method, field) {
    try {
      return await list(method, field);
    } catch (e) {
      if (e.code !== INVALID_ARGUMENT) throw e;
      const all = [];
      for (const section of sections)
        all.push(...(await list(method, field, { section: section.metadata.ref })));
      return all;
    }
  }
  // Topics, materials and grades add detail for the tutor. A gradebook the student can't open
  // is not a reason to lose the rest, so a refusal counts as an empty list.
  const extra = (method, field) => optional(() => bySection(method, field), [PERMISSION_DENIED]);
  const [assignments, studentAssignments, submissions, announcements, topics, materials, grades, me] =
    await Promise.all([
      list('ListAssignments', 'assignments'),
      list('ListStudentAssignments', 'student_assignments'),
      optional(() => list('ListSubmissions', 'submissions')),
      workOnly ? [] : optional(() => bySection('ListAnnouncements', 'announcements')),
      workOnly ? [] : extra('ListTopics', 'topics'),
      workOnly ? [] : extra('ListMaterials', 'materials'),
      workOnly ? [] : extra('ListGrades', 'grades'),
      // Who is signed in, so grades and handed-in work can be limited to that student.
      // A failure only means grades and handed-in work are left out, never a failed read.
      call('GetCurrentUser').catch(() => undefined),
    ]);
  return toSnapshot(
    {
      sections,
      assignments,
      studentAssignments,
      submissions,
      announcements,
      topics,
      materials,
      grades,
      student: me?.user?.metadata?.ref?.resource_id,
    },
    source,
    timezone,
  );
}

const authSchema = registry.getMessage('lmspec.common.v1.AuthorizationPackage');
export function authorization(id, credential, instance, fixture = false) {
  if (!credential) return '';
  if (!['corvus', 'merlin'].includes(id) || !/^[!-~]+$/.test(credential))
    throw new Error('Invalid credential');
  if (!instance) throw new Error('Instance is required');
  const instanceId = instance;
  const field = fixture
    ? 'fixtureSubject'
    : id === 'merlin'
      ? 'googleAccessToken'
      : 'blackbaudSession';
  return header(instanceId, { [field]: credential });
}

/** The endpoint and profile must be chosen by the caller's trusted configuration. */
export function profiledAuthorization(instance, profile, value) {
  if (!/^[a-z][a-z0-9.-]{0,126}[.]v[1-9][0-9]*$/.test(profile) ||
      typeof value !== 'string' || !/^[!-~]+$/.test(value)) throw new Error('Invalid credential');
  return header(instance, { profiled: { profile, value } });
}

function header(instanceId, fields) {
  if (typeof instanceId !== 'string' || !instanceId || new TextEncoder().encode(instanceId).length > 128)
    throw new Error('Instance is required and limited to 128 bytes');
  const bytes = toBinary(authSchema, fromJson(authSchema, { instanceId, ...fields }));
  const header = 'LMSpec ' + base64Encode(bytes, 'url');
  if (header.length > 6144) throw new Error('Authorization package too large');
  return header;
}
