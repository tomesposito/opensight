import { diagnosePrepJoinDuckDb, PrepJoinBudget } from '@opensight/query-engine';
import { readFileSync } from 'node:fs';
import { Worker } from 'node:worker_threads';
import { parseUpload, streamSourceMemory, withPrepMemory, streamPrepDuckDb, queryPrepared, queryPreparedVisual,
  artifactScalar, writeArtifactParquet, readArtifactParquet, type PrepMemoryTable } from '@opensight/query-engine';
import { BlazeTable } from './blaze.js';
import type { WorkerRequest, WireTable } from './contained-work.js';
const table = (t: WireTable): PrepMemoryTable => ({ source: t.source, rowCount: t.rows.length, value: (r, c) => t.rows[r]![c]! });
process.once('disconnect', () => process.exit(0));
process.once('message', (request: WorkerRequest) => {
  void (async () => {
    const watchdog = new Worker(new URL('./execution-watchdog.js', import.meta.url), { workerData: { parentPid: /^PPid:\s+(\d+)/m.exec(readFileSync('/proc/self/status', 'utf8'))?.[1], deadline: request.deadline, rssBytes: request.rssBytes } });
    watchdog.unref();
    watchdog.on('error', () => process.kill(process.pid, 'SIGKILL'));
    if (request.task.kind !== 'xlsx') process.send?.({ executing: true });
    const { task, limits, memoryMb } = request, output = new BlazeTable(limits);
    let result: unknown;
    if (task.kind === 'xlsx') {
      const { utils, write } = await import('xlsx');
      process.send?.({ executing: true });
      const workbook = utils.book_new(), worksheet = utils.aoa_to_sheet([task.table.source.columns.map(c => c.name)]);
      // No second all-rows matrix. SheetJS strings, including leading '=', stay text.
      for (let r = 0; r < task.table.rows.length; r++) utils.sheet_add_aoa(worksheet, [task.table.rows[r]!], { origin: r + 1 });
      utils.book_append_sheet(workbook, worksheet, 'Table');
      const bytes: unknown = write(workbook, { type: 'buffer', bookType: 'xlsx', compression: true });
      if (!Buffer.isBuffer(bytes) || bytes.length > task.maxBytes) throw Object.assign(new Error(), { code: 'TENANT_BUDGET_EXCEEDED' });
      // Never JSON-stringify binary output or copy it into another Buffer.
      process.send?.({ result: bytes, bytes: bytes.length }, () => process.disconnect?.());
      return;
    } else if (task.kind === 'upload') {
      const parsed = parseUpload(task.request); output.start(parsed.columns); for (const row of parsed.rows) output.row(row);
      result = { columns: output.columns, rows: parsed.rows };
    } else if (task.kind === 'parquet-write') {
      output.start(task.columns); output.setCachedInputs(task.cachedInputs);
      for (const row of task.rows) output.row(row.map((value, i) => artifactScalar(value, task.columns[i]!)));
      const sample = await writeArtifactParquet(task.path, output.columns, task.rows, memoryMb);
      result = { rowCount: output.rowCount, decodedBytes: output.bytes, sample };
    } else if (task.kind === 'parquet-read') {
      await readArtifactParquet(task.path, task.columns, task.rowCount, limits.cellChars, output, memoryMb);
      output.setCachedInputs(task.cachedInputs);
      if (output.bytes !== task.decodedBytes) throw Object.assign(new Error(), { code: 'ARTIFACT_INVALID' });
      result = { columns: output.columns, rows: Array.from({ length: output.rowCount }, (_, r) => output.columns.map((_, c) => output.value(r, c))) };
    } else if (task.kind === 'join-diagnostics') {
      const budget = new PrepJoinBudget(() => performance.now(), Math.max(0, request.deadline - Date.now()));
      result = await withPrepMemory(task.tables.map(table), c => diagnosePrepJoinDuckDb(c, task.pipeline, task.sources, task.step,
        { datasets: task.datasets, datasetId: task.id }, budget), { memoryMb });
    } else if (task.kind === 'query') { const t = table(task.table); result = queryPrepared(t.source.columns, t.rowCount, t.value, task.query); }
    else if (task.kind === 'visual') { const t = table(task.table); result = queryPreparedVisual(t.source.columns, t.rowCount, t.value, task.analysis, task.visualId, task.dataSetArn, task.period, task.omitEmptyFilteredGroup); }
    else {
      if (task.kind === 'source') await streamSourceMemory(task.read, table(task.table), limits, output, { memoryMb });
      else await withPrepMemory(task.tables.map(table), c => streamPrepDuckDb(c, task.pipeline, task.sources,
        { datasets: task.datasets, datasetId: task.id, ...(task.through === undefined ? {} : { through: task.through }) }, limits, output), { memoryMb });
      result = { columns: output.columns, rows: Array.from({ length: output.rowCount }, (_, r) => output.columns.map((_, c) => output.value(r, c))) };
    }
    // Intermediate tables use working memory; final query payloads use the result budget.
    const bytes = Buffer.byteLength(JSON.stringify(result));
    if (bytes > ((task.kind === 'query' || task.kind === 'visual' || task.kind === 'join-diagnostics') ? request.resultBytes : limits.datasetBytes)) throw Object.assign(new Error(), { code: 'TENANT_BUDGET_EXCEEDED' });
    process.send?.({ result, bytes: (task.kind === 'query' || task.kind === 'visual' || task.kind === 'join-diagnostics') ? bytes * 4 : output.bytes }, () => process.disconnect?.());
  })().catch((error: unknown) => {
    const code = error && typeof error === 'object' && 'code' in error && typeof error.code === 'string' ? error.code
      : request.task.kind === 'parquet-read' || request.task.kind === 'parquet-write' ? 'ARTIFACT_INVALID' : 'WORKER_EXECUTION_FAILED';
    process.send?.({ errorCode: code }, () => process.disconnect?.());
  });
});
