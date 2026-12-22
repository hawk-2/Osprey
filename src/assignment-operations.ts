import type { AssignmentProgress } from './snapshot.ts';
import { assignmentContent, readProgress } from './map.ts';

const classroom = 'lmspec.classroom.v1.ClassroomService';
const getAssignment = `${classroom}/GetAssignment`;
const getProgress = `${classroom}/GetStudentAssignment`;
const setProgress = `${classroom}/UpdateStudentProgress`;

export const progressValues: Record<AssignmentProgress, string> = {
  'not-started': 'PROGRESS_STATUS_NOT_STARTED',
  'in-progress': 'PROGRESS_STATUS_IN_PROGRESS',
  completed: 'PROGRESS_STATUS_COMPLETED',
};

export async function assignmentCapabilities(provider: (method: string, input: any) => Promise<any>) {
  try {
    const result = await provider('GetCapabilities', { methods: [getAssignment, getProgress, setProgress] });
    const methods = result.capabilities?.methods ?? [];
    const allowed = (method: string) => methods.find((entry: any) =>
      entry.method === method &&
      ['SUPPORT_LEVEL_FULL', 'SUPPORT_LEVEL_PARTIAL'].includes(entry.support) &&
      entry.authorization === 'AUTHORIZATION_STATUS_ALLOWED');
    const readProgress = Boolean(allowed(getProgress));
    return {
      readAssignment: Boolean(allowed(getAssignment)),
      readProgress,
      updateProgress: readProgress && Boolean(allowed(setProgress)?.writable_fields?.paths?.includes('progress')),
    };
  } catch {
    return { readAssignment: false, readProgress: false, updateProgress: false };
  }
}

export async function assignmentOperation({ id, progress, instance, provider, call, expectedProgress }: { id: string; progress?: AssignmentProgress; instance: string; provider: (method: string, input: any) => Promise<any>; call: (method: string, input: any) => Promise<any>; expectedProgress?: AssignmentProgress }) {
  const capabilities = await assignmentCapabilities(provider);
  const ref = {
    provider_id: 'blackbaud',
    instance_id: instance,
    kind: 'RESOURCE_KIND_ASSIGNMENT',
    resource_id: id.slice('corvus:'.length),
  };
  if (!progress) {
    if (!capabilities.readAssignment) return { status: 501, body: { error: 'Corvus does not advertise assignment details.' } };
    const [{ assignment }, current] = await Promise.all([
      call('GetAssignment', { ref }),
      capabilities.readProgress
        ? call('GetStudentAssignment', { assignment: ref }).catch(() => undefined)
        : undefined,
    ]);
    if (!assignment) return { status: 404, body: { error: 'Assignment details were not found.' } };
    const student = current?.student_assignment;
    return {
      status: 200,
      body: {
        ...assignmentContent(assignment),
        progress: readProgress(student?.progress),
        hasStudentAssignment: Boolean(student?.metadata?.ref),
      },
    };
  }

  if (!capabilities.updateProgress) return { status: 501, body: { error: 'Corvus does not allow updating assignment progress.' } };
  const { student_assignment: current } = await call('GetStudentAssignment', { assignment: ref });
  const studentRef = current?.metadata?.ref;
  if (!studentRef) return { status: 404, body: { error: 'Your assignment progress was not found.' } };
  const currentProgress = readProgress(current?.progress);
  if (expectedProgress && currentProgress !== expectedProgress) {
    return { status: 409, body: { error: 'Assignment progress changed after review. Review it again before saving.', progress: currentProgress } };
  }
  if (currentProgress === progress) {
    return { status: 200, body: { progress: currentProgress } };
  }
  const { student_assignment: updated } = await call('UpdateStudentProgress', {
    ref: studentRef,
    progress: progressValues[progress],
  });
  const value = readProgress(updated?.progress);
  return value
    ? { status: 200, body: { progress: value } }
    : { status: 502, body: { error: 'Corvus did not confirm the update. Refresh to check the current progress.' } };
}
