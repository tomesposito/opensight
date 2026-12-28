import type { UploadColumn } from '@opensight/query-engine';

export const databaseIds = ['postgresql', 'mysql', 'mariadb', 'redshift-manual', 'snowflake', 'athena'] as const;
export type DatabaseId = typeof databaseIds[number];
export const isDatabaseId = (id: string): id is DatabaseId => databaseIds.some(engine => engine === id);
export type CatalogPhase = 'test' | 'databases' | 'schemas' | 'tables';
export type ConnectionInput = Record<string, string | number>;
export interface CatalogPage { items: { name: string; kind?: 'table' | 'view' }[]; truncated: boolean }
export interface ConnectedTable { id: string; columns: UploadColumn[] }
export interface TablePreview { columns: UploadColumn[]; rows: Record<string, string | number | boolean | null>[]; truncated: boolean }

type Send = (route: string, method: 'PUT' | 'POST' | 'DELETE', body: unknown, status: number, signal?: AbortSignal) => Promise<unknown>;
function check(ok: unknown, code = 'API_RESPONSE_INVALID'): asserts ok {
  if (!ok) throw Object.assign(new Error('Could not verify the data source request.'), { errorCode: code });
}
function record(raw: unknown): Record<string, unknown> {
  check(raw && typeof raw === 'object' && !Array.isArray(raw));
  return raw as Record<string, unknown>;
}
function columns(value: unknown): UploadColumn[] {
  check(Array.isArray(value) && value.length > 0 && value.length <= 256);
  const seen = new Set<string>();
  return value.map(field => {
    const { name, type } = record(field);
    check(typeof name === 'string' && name.trim() && name.length <= 128 && !seen.has(name));
    check(type === 'STRING' || type === 'INTEGER' || type === 'DECIMAL' || type === 'DATETIME' || type === 'BOOLEAN');
    seen.add(name);
    return { name, type };
  });
}
function route(id: string, version?: number) {
  check(/^[a-zA-Z0-9_-]{1,128}$/.test(id) && (version === undefined || Number.isSafeInteger(version) && version > 0), 'PERSONAL_SETTINGS_INVALID');
  return '/api/sources/' + id;
}

export function connectionClient(send: Send) {
  async function browseConnection(connectorId: DatabaseId, phase: CatalogPhase, connection: ConnectionInput, allowBillableReads: boolean, signal?: AbortSignal): Promise<CatalogPage> {
    check(isDatabaseId(connectorId) && allowBillableReads === true, 'PERSONAL_CONSENT_REQUIRED');
    const result = record(await send('/api/connectors/' + connectorId + '/browse', 'POST', { phase, connection, allowBillableReads }, 200, signal));
    const { items, truncated } = result;
    check(Array.isArray(items) && items.length <= 200 && typeof truncated === 'boolean');
    return { truncated, items: items.map(item => {
      const { name, kind } = record(item);
      check(typeof name === 'string' && name.trim() && name.length <= 512 && (kind === undefined || kind === 'table' || kind === 'view'));
      return kind ? { name, kind } : { name };
    }) };
  }
  async function saveConnection(id: string, connectorId: DatabaseId, connection: ConnectionInput, allowBillableReads: boolean, signal?: AbortSignal): Promise<ConnectedTable> {
    check(isDatabaseId(connectorId) && allowBillableReads === true, 'PERSONAL_CONSENT_REQUIRED');
    const result = record(await send(route(id), 'PUT', { connectorId, connection, allowBillableReads }, 201, signal));
    check(result.id === id && result.connectorId === connectorId && result.state === 'active' && result.version === 1);
    return { id, columns: columns(result.columns) };
  }
  async function previewConnection(id: string, signal?: AbortSignal): Promise<TablePreview> {
    const result = record(await send(route(id) + '/preview', 'POST', { limit: 10 }, 200, signal));
    const fields = columns(result.columns);
    const { rows, truncated } = result;
    check(Array.isArray(rows) && rows.length <= 10 && typeof truncated === 'boolean');
    return { columns: fields, truncated, rows: rows.map(row => {
      const values = record(row);
      return Object.fromEntries(fields.map(({ name }) => {
        const value = values[name];
        check(Object.hasOwn(values, name) && (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'));
        return [name, value];
      }));
    }) };
  }
  async function updateCredentials(id: string, expectedVersion: number, credentials: ConnectionInput, allowBillableReads: boolean, signal?: AbortSignal) {
    check(allowBillableReads === true, 'PERSONAL_CONSENT_REQUIRED');
    const result = record(await send(route(id, expectedVersion) + '/rotate', 'POST', { expectedVersion, credentials, allowBillableReads }, 200, signal));
    check(result.updated === true && result.version === expectedVersion + 1);
  }
  async function retireConnection(id: string, expectedVersion: number, signal?: AbortSignal) {
    const result = record(await send(route(id, expectedVersion), 'DELETE', { expectedVersion }, 200, signal));
    check(result.retired === true);
  }
  return { browseConnection, saveConnection, previewConnection, updateCredentials, retireConnection };
}
export type ConnectionClient = ReturnType<typeof connectionClient>;
