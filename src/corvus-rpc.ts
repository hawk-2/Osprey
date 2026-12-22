import { createFileRegistry, fromBinary, fromJson, toJson, type DescMethodUnary, type JsonObject } from "@bufbuild/protobuf";
import { FileDescriptorSetSchema } from "@bufbuild/protobuf/wkt";
import { base64Decode } from "@bufbuild/protobuf/wire";
import { createGrpcWebTransport } from "@connectrpc/connect-web";
import schema from "./schema.generated.mjs";
import { assignmentContent, readProgress } from "./map.ts";
import type { AssignmentCapabilities, AssignmentProgress as Progress } from "./snapshot.ts";
export type AssignmentDetail = { instructions?: string; resources?: string[]; progress?: Progress; hasStudentAssignment?: boolean };

export const registry = createFileRegistry(fromBinary(FileDescriptorSetSchema, base64Decode(schema)));

export type CorvusOptions = {
  endpoint: string;
  instance: string;
  headers: HeadersInit;
  fetch: typeof fetch;
  capabilities?: AssignmentCapabilities;
};

const progressValue: Record<Progress, string> = {
  "not-started": "PROGRESS_STATUS_NOT_STARTED",
  "in-progress": "PROGRESS_STATUS_IN_PROGRESS",
  completed: "PROGRESS_STATUS_COMPLETED",
};

type StudentAssignment = {
  metadata?: { ref?: JsonObject };
  progress?: string;
};

export async function readCorvusAssignment(
  { endpoint, instance, headers, fetch, capabilities }: CorvusOptions,
  id: string,
  progress?: Progress,
  signal?: AbortSignal,
  expectedProgress?: Progress,
): Promise<AssignmentDetail> {
  const transport = createGrpcWebTransport({ baseUrl: endpoint, useBinaryFormat: true, fetch });
  const classroom = registry.getService("lmspec.classroom.v1.ClassroomService")!;
  const call = async (method: string, input: JsonObject) => {
    const rpc = classroom.methods.find(({ name }) => name === method);
    if (!rpc || rpc.methodKind !== "unary") throw new Error(`Unknown unary LMSpec method ${method}.`);
    const reply = await transport.unary(rpc as DescMethodUnary, signal, 100_000, headers, fromJson(rpc.input, input));
    return toJson(rpc.output, reply.message, { useProtoFieldName: true }) as JsonObject;
  };
  const ref = {
    provider_id: "blackbaud",
    instance_id: instance,
    kind: "RESOURCE_KIND_ASSIGNMENT",
    resource_id: id.slice("corvus:".length),
  };
  const studentAssignment = async () =>
    (await call("GetStudentAssignment", { assignment: ref })).student_assignment as StudentAssignment | undefined;

  if (progress) {
    const current = await studentAssignment();
    if (!current?.metadata?.ref) throw new Error("Blackbaud could not find your progress for this assignment.");
    if (expectedProgress && readProgress(current.progress) !== expectedProgress) {
      throw new Error("Assignment progress changed after review. Review it again before saving.");
    }
    const reply = await call("UpdateStudentProgress", { ref: current.metadata.ref, progress: progressValue[progress] });
    const updated = reply.student_assignment as StudentAssignment | undefined;
    return { progress: readProgress(updated?.progress) };
  }

  const [reply, student] = await Promise.all([
    call("GetAssignment", { ref }),
    capabilities?.readProgress ? studentAssignment().catch(() => undefined) : undefined,
  ]);
  const assignment = reply.assignment as JsonObject | undefined;
  if (!assignment) throw new Error("Blackbaud could not find this assignment.");
  return {
    ...assignmentContent(assignment),
    progress: readProgress(student?.progress),
    hasStudentAssignment: Boolean(student?.metadata?.ref),
  };
}
