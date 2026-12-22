import type { Source, Records } from './direct.mjs';
export function readBrowser(source: Source & { instance: string }, endpoint: string, token: string, options?: { fetch?: (input: URL | RequestInfo, init?: RequestInit) => Promise<Response>; timezone?: string; credentialProfile?: string }): Promise<Records>;
