import { browsePersonalRelational, discoverPersonalRelational, streamPersonalRelational, RelationalError,
  type CatalogPhase, type CatalogResult, type ExecutionControl, type PrepReadLimits, type PrepSink, type SourceRead, type UploadColumn } from '@opensight/query-engine';
import { MetadataError } from './metadata-db.js';

/** Provider authentication failures belong to this connection, never the
 * OpenSight session. Only named diagnostics cross the provider boundary. */
async function relational<T>(action: Promise<T>): Promise<T> {
  try { return await action; }
  catch (error) {
    if (error instanceof RelationalError) throw new MetadataError(error.code, error.code === 'RELATIONAL_SETTINGS_INVALID' ? 400 : 422);
    throw error;
  }
}

export function browseRelational(id: string, connection: unknown, phase: CatalogPhase, control: ExecutionControl): Promise<CatalogResult> {
  return relational(browsePersonalRelational(id, connection, phase, control));
}
export function discoverRelational(id: string, connection: unknown, control: ExecutionControl): Promise<UploadColumn[]> {
  return relational(discoverPersonalRelational(id, connection, control));
}
export function streamRelational(id: string, connection: unknown, read: SourceRead,
  limits: PrepReadLimits, sink: PrepSink, control?: ExecutionControl): Promise<void> {
  return relational(streamPersonalRelational(id, connection, read, limits, sink, control));
}
