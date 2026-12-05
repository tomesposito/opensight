import { createElement, useEffect, useRef, type ReactNode } from 'react';
import { compileVisual, type CompiledVisual } from './compiler.js';
import { compileHighchartsVisual, highchartsCovers, type HighchartsOptions } from './highcharts.js';
import { EChartsVisual } from './EChartsVisual.js';
import type { ChartInteractionProps, VisualRenderer } from './renderer.js';

/**
 * External renderer loading (issue #414, D-104 Q3(a)/Q4(a)).
 *
 * A configured external renderer may load from exactly two kinds of source:
 * (i) a file the customer placed in their own deployment, or (ii) the
 * vendor's official CDN (code.highcharts.com) at a pinned version whose
 * integrity hash is verified BEFORE the script executes. Every other source
 * is refused. Any refusal, load failure, or missing vendor global falls back
 * to ECharts — loading never throws into the render path.
 */

export type ExternalRendererSource =
  | { kind: 'deployment'; path: string; integrity?: string }
  | { kind: 'cdn'; url: string; version: string; integrity: string };

export const EXTERNAL_RENDERER_CDN_HOST = 'code.highcharts.com';

export type ExternalRendererRefusal =
  | 'source-shape' | 'deployment-path' | 'cdn-url' | 'cdn-host' | 'cdn-unpinned' | 'integrity-shape' | 'integrity-mismatch' | 'fetch-failed' | 'execute-failed' | 'global-missing';

export class ExternalRendererError extends Error {
  readonly reason: ExternalRendererRefusal;
  constructor(reason: ExternalRendererRefusal, message: string) {
    super(message);
    this.name = 'ExternalRendererError';
    this.reason = reason;
  }
}

const INTEGRITY_PATTERN = /^(sha256|sha384|sha512)-[A-Za-z0-9+/]+={0,2}$/;
const PINNED_VERSION_PATTERN = /^\d+\.\d+\.\d+$/;

export function validateExternalRendererSource(source: unknown): ExternalRendererSource {
  if (!source || typeof source !== 'object') throw new ExternalRendererError('source-shape', 'External renderer source must be an object.');
  const candidate = source as Record<string, unknown>;
  if (candidate.kind === 'deployment') {
    const { path, integrity } = candidate;
    if (typeof path !== 'string' || !path
      || path.includes('\\') || path.startsWith('/') || /^[a-z][a-z0-9+.-]*:/i.test(path) || path.startsWith('//')
      || path.split('/').includes('..') || !path.endsWith('.js')) {
      throw new ExternalRendererError('deployment-path', 'A deployment renderer source must be a relative .js path inside the deployment, with no scheme, host or parent traversal.');
    }
    if (integrity !== undefined && (typeof integrity !== 'string' || !INTEGRITY_PATTERN.test(integrity))) {
      throw new ExternalRendererError('integrity-shape', 'A deployment renderer integrity value must be a sha256/sha384/sha512 hash.');
    }
    return integrity === undefined ? { kind: 'deployment', path } : { kind: 'deployment', path, integrity: integrity as string };
  }
  if (candidate.kind === 'cdn') {
    const { url, version, integrity } = candidate;
    if (typeof integrity !== 'string' || !INTEGRITY_PATTERN.test(integrity)) {
      throw new ExternalRendererError('integrity-shape', 'A CDN renderer source requires an integrity hash (sha256/sha384/sha512) that is verified before execution.');
    }
    if (typeof version !== 'string' || !PINNED_VERSION_PATTERN.test(version)) {
      throw new ExternalRendererError('cdn-unpinned', 'A CDN renderer source must pin an exact version (x.y.z).');
    }
    let parsed: URL;
    try { parsed = new URL(typeof url === 'string' ? url : ''); } catch { throw new ExternalRendererError('cdn-url', 'A CDN renderer source requires a valid URL.'); }
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) throw new ExternalRendererError('cdn-url', 'A CDN renderer source must be an https URL without credentials.');
    if (parsed.hostname !== EXTERNAL_RENDERER_CDN_HOST) throw new ExternalRendererError('cdn-host', `A CDN renderer may load only from the vendor's official CDN (${EXTERNAL_RENDERER_CDN_HOST}).`);
    if (!parsed.pathname.split('/').includes(version) || !parsed.pathname.endsWith('.js')) {
      throw new ExternalRendererError('cdn-unpinned', 'The CDN renderer URL must name the pinned version in its path and point at a .js file.');
    }
    return { kind: 'cdn', url: parsed.toString(), version, integrity };
  }
  throw new ExternalRendererError('source-shape', 'External renderer source kind must be "deployment" or "cdn".');
}

const base64 = (bytes: Uint8Array): string => {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
};

/** Verify fetched script bytes against a Subresource Integrity value. */
export async function verifyExternalRendererIntegrity(bytes: Uint8Array, integrity: string): Promise<boolean> {
  const match = INTEGRITY_PATTERN.exec(integrity);
  if (!match) return false;
  const digest = await globalThis.crypto.subtle.digest(match[1]!.toUpperCase().replace('SHA', 'SHA-'), bytes as BufferSource);
  return base64(new Uint8Array(digest)) === integrity.slice(match[1]!.length + 1);
}

/** The slice of the vendor global this adapter drives (Highcharts-compatible). */
export interface ExternalChartLibrary {
  chart(container: unknown, options: HighchartsOptions): { destroy(): void };
}

export interface ExternalRendererLoadDeps {
  fetchBytes?: (source: ExternalRendererSource) => Promise<Uint8Array>;
  execute?: (bytes: Uint8Array, source: ExternalRendererSource) => Promise<void> | void;
  globalLibrary?: () => unknown;
}

export type ExternalRendererLoadResult =
  | { status: 'loaded'; renderer: VisualRenderer; source: ExternalRendererSource }
  | { status: 'fallback'; reason: ExternalRendererRefusal; message: string };

const defaultFetchBytes = async (source: ExternalRendererSource): Promise<Uint8Array> => {
  const response = await fetch(source.kind === 'cdn' ? source.url : source.path);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return new Uint8Array(await response.arrayBuffer());
};

/** Browser execution: run the verified bytes as a classic script from a blob URL. Never used for unverified CDN bytes. */
const defaultExecute = async (bytes: Uint8Array): Promise<void> => {
  const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: 'text/javascript' }));
  try {
    await new Promise<void>((resolve, reject) => {
      const script = document.createElement('script');
      script.src = url;
      script.onload = () => resolve();
      script.onerror = () => reject(new Error('script failed to load'));
      document.head.appendChild(script);
      script.remove();
    });
  } finally { URL.revokeObjectURL(url); }
};

const asLibrary = (value: unknown): ExternalChartLibrary | undefined => {
  const chart = (value as { chart?: unknown } | null | undefined)?.chart;
  return typeof chart === 'function' ? (value as ExternalChartLibrary) : undefined;
};

function ExternalVisual({ compiled, library }: { compiled: CompiledVisual<HighchartsOptions>; library: ExternalChartLibrary }) {
  const container = useRef<HTMLDivElement>(null);
  const { option, model: { title } } = compiled;
  useEffect(() => {
    if (!container.current) return;
    const chart = library.chart(container.current, option);
    return () => chart.destroy();
  }, [library, option]);
  return createElement('div', { ref: container, className: 'chart', role: 'img', 'aria-label': compiled.model.formatting?.altText ?? title });
}

/**
 * The external VisualRenderer: covered kinds compile to the external target
 * and render through the loaded library; every other kind falls back to
 * ECharts for that visual alone. `rendererUsed` reports the choice per visual.
 */
export function createExternalRenderer(library: ExternalChartLibrary): VisualRenderer {
  return {
    compile(input) {
      const probe = compileVisual(input);
      if (!highchartsCovers(probe.model.kind) || probe.model.facet) {
        return { compiled: probe, rendererUsed: 'echarts', renderChart: (props: ChartInteractionProps): ReactNode => createElement(EChartsVisual, { ...props, compiled: probe }) };
      }
      const compiled = compileHighchartsVisual(input);
      return { compiled, rendererUsed: 'external', renderChart: (): ReactNode => createElement(ExternalVisual, { compiled, library }) };
    },
  };
}

/**
 * Load a configured external renderer. Validation and (for CDN sources, and
 * deployment sources that carry one) integrity verification happen before
 * any execution; every failure resolves to the ECharts fallback result.
 */
export async function loadExternalRenderer(source: unknown, deps: ExternalRendererLoadDeps = {}): Promise<ExternalRendererLoadResult> {
  let validated: ExternalRendererSource;
  try { validated = validateExternalRendererSource(source); }
  catch (error) { return { status: 'fallback', reason: error instanceof ExternalRendererError ? error.reason : 'source-shape', message: error instanceof Error ? error.message : String(error) }; }
  let bytes: Uint8Array;
  try { bytes = await (deps.fetchBytes ?? defaultFetchBytes)(validated); }
  catch (error) { return { status: 'fallback', reason: 'fetch-failed', message: `External renderer could not be fetched: ${error instanceof Error ? error.message : String(error)}` }; }
  const integrity = validated.kind === 'cdn' ? validated.integrity : validated.integrity;
  if (integrity) {
    let verified = false;
    try { verified = await verifyExternalRendererIntegrity(bytes, integrity); } catch { verified = false; }
    if (!verified) return { status: 'fallback', reason: 'integrity-mismatch', message: 'External renderer integrity verification failed; the script was refused and not executed.' };
  }
  try { await (deps.execute ?? defaultExecute)(bytes, validated); }
  catch (error) { return { status: 'fallback', reason: 'execute-failed', message: `External renderer failed to execute: ${error instanceof Error ? error.message : String(error)}` }; }
  const library = asLibrary(deps.globalLibrary ? deps.globalLibrary() : (globalThis as { Highcharts?: unknown }).Highcharts);
  if (!library) return { status: 'fallback', reason: 'global-missing', message: 'External renderer executed but did not provide its chart library; falling back to ECharts.' };
  return { status: 'loaded', renderer: createExternalRenderer(library), source: validated };
}
