import net from 'node:net';
import mysql, { type FieldPacket } from 'mysql2';
import pg from 'pg';
import { mysqlSessionSql } from './mysql-session.js';
import { queryFormat } from './source-mysql.js';
import { redshiftSessionSql } from './redshift-executor.js';
import { ExecutionCancelledError, type ExecutionControl } from './prep-stream.js';
import { mysqlFamily, RelationalError, resolveRelationalHost, type RelationalSettings } from './relational-endpoint.js';

export interface WireField { name: string; type: number; binary?: boolean }
export interface RelationalStatement {
  sql: string;
  parameters?: (string | number)[];
  row(values: unknown[]): void;
}

/** A fresh, single-use socket per operation. Connection, TLS, session setup
 * and streamed rows all share the same deadline, starting before DNS. */
export async function executeRelational(c: RelationalSettings, statement: RelationalStatement,
  control: ExecutionControl): Promise<WireField[]> {
  const ms = Math.min(10_000, control.executionMs ?? 10_000);
  if (!Number.isSafeInteger(ms) || ms < 1 || control.signal?.aborted) throw new ExecutionCancelledError();
  control.check?.();
  const deadline = performance.now() + ms;
  const signal = AbortSignal.any([AbortSignal.timeout(ms), ...(control.signal ? [control.signal] : [])]);
  let connected = false, closed = false, close: (() => void) | undefined, consumerError: unknown;
  const check = () => {
    if (closed || signal.aborted || performance.now() >= deadline) throw new ExecutionCancelledError();
    try { control.check?.(); } catch (error) { consumerError = error; throw error; }
  };
  let rejectFailure: (error: unknown) => void;
  const failure = new Promise<never>((_, reject) => { rejectFailure = reject; });
  const cancel = () => rejectFailure(new ExecutionCancelledError());
  signal.addEventListener('abort', cancel, { once: true });
  const row = (raw: unknown) => {
    if (closed || consumerError) return;
    try {
      check();
      if (!Array.isArray(raw)) throw new RelationalError('RELATIONAL_QUERY_FAILED');
      statement.row(raw);
    } catch (error) {
      consumerError = error;
      rejectFailure(error);
      close?.(); close = undefined;
    }
  };
  const run = async () => {
    const address = await resolveRelationalHost(c.host, signal);
    check();
    const common = { port: c.port, database: c.database, user: c.username, password: c.password };
    if (mysqlFamily(c.id)) {
      // mysql2 takes SNI and certificate identity from host. Supplying a
      // numeric transport separately prevents a second DNS resolution.
      const client = mysql.createConnection({
        ...common, host: c.host, stream: () => net.connect({ host: address, port: c.port }),
        ssl: { rejectUnauthorized: true, verifyIdentity: true, minVersion: 'TLSv1.2' },
        connectTimeout: 3000, charset: 'utf8mb4', timezone: 'Z', dateStrings: true, supportBigNumbers: true,
        bigNumberStrings: true, rowsAsArray: true, multipleStatements: false, flags: ['-LOCAL_FILES'],
        maxAllowedPacket: 4 * 1024 * 1024, enableKeepAlive: false, queryFormat,
      });
      close = () => client.destroy();
      client.on('error', rejectFailure);
      await new Promise<void>((resolve, reject) => client.connect(error => error ? reject(error) : resolve()));
      check(); connected = true;
      await client.promise().query(mysqlSessionSql(c.id)); check();
      await client.promise().query('SET SESSION TRANSACTION READ ONLY'); check();
      return new Promise<WireField[]>((resolve, reject) => {
        let fields: WireField[] | undefined;
        const query = client.query({ sql: statement.sql, values: statement.parameters });
        query.on('error', reject).on('fields', (raw: unknown) => {
          if (fields || !Array.isArray(raw)) return reject(new RelationalError('RELATIONAL_QUERY_FAILED'));
          fields = raw.map((f: FieldPacket) => ({ name: f.name, type: f.columnType ?? f.type ?? -1, binary: f.characterSet === 63 }));
        }).on('result', row).on('end', () => resolve(fields ?? []));
      });
    }
    // pg opens the numeric address and preserves ssl.servername when the
    // host is an IP. The original DNS name must pass Node's TLS check.
    const client = new pg.Client({
      ...common, host: address, ssl: { rejectUnauthorized: true, servername: c.host, minVersion: 'TLSv1.2' },
      sslnegotiation: 'postgres', application_name: 'OpenSight', connectionTimeoutMillis: 3000, query_timeout: 0,
    });
    // pg otherwise includes process-level PGOPTIONS and PGREPLICATION in
    // the startup packet. Never send operator settings to a personal host.
    if ('connectionParameters' in client && client.connectionParameters) {
      Object.assign(client.connectionParameters, { options: undefined, replication: undefined });
    }
    close = () => { client.connection.stream.destroy(); void client.end().catch(() => {}); };
    client.on('error', rejectFailure);
    await client.connect(); check(); connected = true;
    const setup = c.id === 'redshift-manual' ? redshiftSessionSql :
      ['SET default_transaction_read_only = on', 'SET search_path TO pg_catalog', "SET TIME ZONE 'UTC'", 'SET statement_timeout = 10000'];
    for (const sql of setup) { await client.query(sql); check(); }
    return new Promise<WireField[]>((resolve, reject) => {
      const config = { text: statement.sql, values: statement.parameters, rowMode: 'array' as const,
        types: { getTypeParser: () => (value: string) => value } };
      const query = new pg.Query<unknown[]>(config);
      query.on('error', reject).on('row', row).on('end', result => {
        if (!Array.isArray(result.fields)) return reject(new RelationalError('RELATIONAL_QUERY_FAILED'));
        resolve(result.fields.map(f => ({ name: f.name, type: f.dataTypeID })));
      });
      client.query(query);
    });
  };
  try {
    const fields = await Promise.race([run(), failure]); check(); return fields;
  } catch (error) {
    if (signal.aborted || error instanceof ExecutionCancelledError) throw new ExecutionCancelledError();
    if (error instanceof RelationalError || (consumerError !== undefined && error === consumerError)) throw error;
    const code = error instanceof Error && 'code' in error ? error.code : undefined;
    if (code === '28P01' || code === '28000' || code === 'ER_ACCESS_DENIED_ERROR') throw new RelationalError('RELATIONAL_AUTH_FAILED');
    throw new RelationalError(connected ? 'RELATIONAL_QUERY_FAILED' : 'RELATIONAL_CONNECTION_FAILED');
  } finally {
    closed = true;
    signal.removeEventListener('abort', cancel);
    close?.();
  }
}
