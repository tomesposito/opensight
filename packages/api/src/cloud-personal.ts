import { browsePersonalAthena, browsePersonalSnowflake, discoverPersonalAthena, streamPersonalAthena,
  PersonalAthenaError, SnowflakeDiscoveryError, type CatalogPhase, type CatalogResult, type ExecutionControl,
  type PrepReadLimits, type PrepSink, type SourceRead, type UploadColumn } from '@opensight/query-engine';
import { sourceError } from './source-schema.js';

/** Keep provider rejections distinct from OpenSight session/authorization failures. */
async function cloud<T>(run: () => Promise<T>): Promise<T> {
  try { return await run(); }
  catch (error) {
    if (error instanceof SnowflakeDiscoveryError || error instanceof PersonalAthenaError)
      sourceError(error.code, error.code.endsWith('_SETTINGS_INVALID') ? 400 : 422);
    throw error;
  }
}

export function browseCloud(id: string, connection: unknown, phase: CatalogPhase, control: ExecutionControl): Promise<CatalogResult> {
  return cloud(() => {
    if (id === 'snowflake') return browsePersonalSnowflake(connection, phase, control);
    if (id === 'athena') return browsePersonalAthena(connection, phase, control);
    return sourceError();
  });
}

// Personal Snowflake saves and reads keep their existing v6 secret and target checks.
export function discoverCloud(id: string, connection: unknown, control: ExecutionControl): Promise<UploadColumn[]> {
  return cloud(() => id === 'athena' ? discoverPersonalAthena(connection, control) : sourceError());
}

export function streamCloud(id: string, connection: unknown, read: SourceRead, limits: PrepReadLimits, sink: PrepSink,
  control?: ExecutionControl): Promise<void> {
  return cloud(() => id === 'athena' ? streamPersonalAthena(connection, read, limits, sink, control) : sourceError());
}
