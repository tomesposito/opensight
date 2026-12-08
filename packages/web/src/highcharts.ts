import { CompileError, compileVisual, type CompiledVisual } from './compiler.js';

/**
 * Highcharts compile target (issue #413, D-104 Q4(a)/Q8(a)).
 *
 * The same visual definition the ECharts target consumes compiles here to a
 * plain Highcharts options object. There is no second grammar: this target
 * runs the shared compiler (validation, sorting, category limits and
 * aggregation are identical) and translates the compiled result. No
 * Highcharts code or asset is bundled — the target produces option objects
 * only, and conformance is tested on the options we produce, never on the
 * vendor's rendering of them.
 *
 * Coverage is the D-104 core set: bar, line, area, pie/donut, scatter and
 * combo. Any other kind is reported as not covered via `highchartsCovers`,
 * and `compileHighchartsVisual` refuses it, so the render path can fall back
 * to ECharts per visual (the fallback ships in issue #414). Faceted
 * (small-multiples) core visuals are also not covered by this slice: their
 * multi-panel layout has no single-chart analogue here, so they fall back
 * the same way instead of silently dropping panels. Forecast-enabled
 * visuals are likewise not covered (#437): their confidence band and
 * bounded forecast points have no faithful translation here yet.
 */
export const HIGHCHARTS_CORE_KINDS = ['bar', 'line', 'area', 'pie', 'scatter', 'combo'] as const;
export type HighchartsCoreKind = (typeof HIGHCHARTS_CORE_KINDS)[number];

export function highchartsCovers(kind: string): kind is HighchartsCoreKind {
  return (HIGHCHARTS_CORE_KINDS as readonly string[]).includes(kind);
}

export interface HighchartsPoint {
  name?: string;
  x?: number;
  y: number | null;
}

export interface HighchartsSeries {
  type: 'column' | 'bar' | 'line' | 'area' | 'pie' | 'scatter';
  name?: string;
  data: (number | null | HighchartsPoint)[];
  /** Highcharts pie/donut inner size, e.g. '42%'; absent for a full pie. */
  innerSize?: string;
  stacking?: 'normal';
  connectNulls?: boolean;
}

export interface HighchartsOptions {
  chart: { type: HighchartsSeries['type'] };
  title?: { text: string };
  subtitle?: { text: string };
  colors?: string[];
  xAxis?: { categories?: string[]; title?: { text: string } };
  yAxis?: { title?: { text: string } };
  legend: { enabled: boolean };
  tooltip: { enabled: boolean };
  credits: { enabled: false };
  series: HighchartsSeries[];
}

type RawDatum = number | null | { name?: unknown; value?: unknown; symbolSize?: unknown };
interface RawSeries { type?: unknown; name?: unknown; data?: unknown }
interface RawAxis { type?: unknown; data?: unknown; name?: unknown }

const rawSeries = (option: unknown): RawSeries[] => {
  const series = (option as { series?: unknown }).series;
  if (series === undefined) return [];
  return (Array.isArray(series) ? series : [series]) as RawSeries[];
};
const rawAxis = (option: unknown, key: 'xAxis' | 'yAxis'): RawAxis | undefined => {
  const axis = (option as Record<string, unknown>)[key];
  if (axis === undefined || Array.isArray(axis)) return undefined;
  return axis as RawAxis;
};
const categories = (option: unknown): string[] | undefined => {
  // Horizontal bars put the category axis on the ECharts yAxis; Highcharts
  // still wants the categories declared once (it inverts for 'bar').
  for (const key of ['xAxis', 'yAxis'] as const) {
    const axis = rawAxis(option, key);
    if (axis?.type === 'category' && Array.isArray(axis.data)) return axis.data.map(value => String(value));
  }
  return undefined;
};
const axisTitle = (option: unknown, key: 'xAxis' | 'yAxis'): string | undefined => {
  const name = rawAxis(option, key)?.name;
  return typeof name === 'string' && name ? name : undefined;
};
/** ECharts scalar series data: plain numbers/nulls, or datum objects whose
 *  `value` carries the number (detailed-tooltip / formatting passes). */
const scalarData = (series: RawSeries): (number | null)[] => {
  if (!Array.isArray(series.data)) return [];
  return (series.data as RawDatum[]).map(datum => {
    if (datum === null || typeof datum === 'number') return datum;
    const value = (datum as { value?: unknown }).value;
    return typeof value === 'number' ? value : null;
  });
};

export function compileHighchartsVisual(input: Parameters<typeof compileVisual>[0]): CompiledVisual<HighchartsOptions> {
  const compiled = compileVisual(input);
  const { model } = compiled;
  if (!highchartsCovers(model.kind) || model.facet) {
    throw new CompileError(input.path, `${model.kind} is not covered by the Highcharts compile target`);
  }
  if (model.forecast?.enabled) {
    // A forecast's confidence band is a hidden lower bound plus a stacked
    // interval width, and its segment points carry lower/upper bounds.
    // Translating those series as ordinary lines would present the interval
    // width as an observed series (#437), so a forecast-enabled visual is
    // not covered either: the render path delegates it to ECharts until
    // this adapter implements forecast semantics.
    throw new CompileError(input.path, `${model.kind} with an enabled forecast is not covered by the Highcharts compile target`);
  }
  const kind: HighchartsCoreKind = model.kind;
  const source = rawSeries(compiled.option);
  const cats = categories(compiled.option);
  const base: Omit<HighchartsOptions, 'chart' | 'series'> = {
    ...(model.titleVisible && model.title ? { title: { text: model.title } } : {}),
    ...(model.subtitleVisible && model.subtitle ? { subtitle: { text: model.subtitle } } : {}),
    ...(Array.isArray(compiled.option.color) ? { colors: compiled.option.color as string[] } : {}),
    legend: { enabled: model.legend },
    tooltip: { enabled: model.tooltip },
    credits: { enabled: false },
  };
  let options: HighchartsOptions;
  if (kind === 'pie') {
    const series = source[0];
    const data: HighchartsPoint[] = Array.isArray(series?.data)
      ? (series.data as RawDatum[]).map(datum => {
          const point = datum as { name?: unknown; value?: unknown };
          return { ...(typeof point.name === 'string' ? { name: point.name } : {}), y: typeof point.value === 'number' ? point.value : null };
        })
      : [];
    options = {
      ...base,
      chart: { type: 'pie' },
      series: [{
        type: 'pie',
        ...(typeof series?.name === 'string' ? { name: series.name } : {}),
        data,
        ...(model.innerRadius !== '0%' ? { innerSize: model.innerRadius } : {}),
      }],
    };
  } else if (kind === 'scatter') {
    const data: HighchartsPoint[] = Array.isArray(source[0]?.data)
      ? (source[0]!.data as RawDatum[]).map(datum => {
          const point = datum as { name?: unknown; value?: unknown };
          const value = Array.isArray(point.value) ? point.value : [];
          return {
            ...(typeof point.name === 'string' ? { name: point.name } : {}),
            x: typeof value[0] === 'number' ? value[0] : undefined,
            y: typeof value[1] === 'number' ? value[1] : null,
          };
        })
      : [];
    const xTitle = axisTitle(compiled.option, 'xAxis');
    const yTitle = axisTitle(compiled.option, 'yAxis');
    options = {
      ...base,
      chart: { type: 'scatter' },
      xAxis: { ...(xTitle ? { title: { text: xTitle } } : {}) },
      yAxis: { ...(yTitle ? { title: { text: yTitle } } : {}) },
      series: [{ type: 'scatter', ...(typeof source[0]?.name === 'string' ? { name: source[0].name } : {}), data }],
    };
  } else {
    const chartType = kind === 'bar' ? (model.horizontal ? 'bar' : 'column')
      : kind === 'combo' ? (model.horizontal ? 'bar' : 'column')
      : kind;
    const seriesType = (index: number): HighchartsSeries['type'] => {
      if (kind === 'combo') return index === 0 ? chartType : 'line';
      if (kind === 'area') return 'area';
      if (kind === 'line') return 'line';
      return chartType;
    };
    options = {
      ...base,
      chart: { type: chartType },
      // Highcharts inverts the axes itself for chart type 'bar', so the
      // categories stay on the xAxis declaration either way.
      xAxis: { categories: cats },
      yAxis: {},
      series: source.map((series, index) => ({
        type: seriesType(index),
        ...(typeof series.name === 'string' ? { name: series.name } : {}),
        data: scalarData(series),
        ...(kind === 'bar' && model.stacked ? { stacking: 'normal' as const } : {}),
        ...(kind === 'line' || kind === 'area' || (kind === 'combo' && index > 0) ? { connectNulls: false } : {}),
      })),
    };
  }
  return { ...compiled, option: options };
}
