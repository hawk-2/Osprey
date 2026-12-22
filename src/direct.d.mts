import type { DescMethodUnary } from '@bufbuild/protobuf';
import type { MapperSource } from './map.ts';
import type { Assignment, Announcement, Material } from './snapshot.ts';
export type Source = MapperSource;
export type Records = { assignments: Assignment[]; announcements: Announcement[]; materials: Material[] };
export function readAdapter(unary: (path: string, bytes: Uint8Array, rpc: DescMethodUnary) => Promise<Uint8Array>, source: Source, timezone: string, options?: { workOnly?: boolean }): Promise<Records>;
export function authorization(id: string, credential: string, instance: string, fixture?: boolean): string;
export function profiledAuthorization(instance: string, profile: string, value: string): string;
