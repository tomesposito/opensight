import type { LineSeriesOption } from 'echarts';
import type { CompiledVisual } from './compiler.js';
import { FACETED_KINDS, facetLayout, groupRowsByFacet, type FacetLayout } from './facet-layout.js';
import { fieldName, hasConditionalColors, hasReferenceLines } from './formatting.js';
import { formatMetric } from './governed-metrics.js';
import type { Cell, Field } from './model.js';
import { detailedTooltipKinds, displayCell, richTextEscape, TOOLTIP_AGGREGATION_WORD } from './tooltip-content.js';
import { countryNames } from './geo/world.js';
import { colorValid, LIGHT_THEME } from './themes.js';

// Match displayCell's precision without pulling the compiler into this bundle.
const number = new Intl.NumberFormat('en-US', { maximumFractionDigits: 12 });

export const percent = new Intl.NumberFormat('en-US', { style: 'percent', maximumFractionDigits: 1 }).format;

// Point labels need the visible total once per plot, not once per slice.
function shareTotal(values: (number | null)[]) {
  return values.reduce<number>((sum, value) => sum + (value ?? 0), 0);
}

function seriesData(option: CompiledVisual['option'], type: string, index = 0): unknown[] {
  const s = Array.isArray(option.series) ? option.series[index] : undefined;
  if (s?.type !== type || !s || !('data' in s) || !Array.isArray(s.data)) throw new Error(`Expected compiled ${type} data`);
  return s.data;
}

function finite(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error('Expected a finite number');
  return value;
}

// Use the compiler's invisible bases and visible magnitudes together. This
// preserves crossings of zero, breakdown limits, Other, and subtotal colors.
function waterfallBars(option: CompiledVisual['option'], rowIndex: CompiledVisual['waterfallRowIndex']) {
  const bases = seriesData(option, 'bar');
  return seriesData(option, 'bar', 1).map((item, i) => {
    const { name, delta, itemStyle, value, sourceRowIndex } = item as Record<string, unknown>;
    const color = (itemStyle as { color?: unknown })?.color;
    if (typeof name !== 'string' || typeof color !== 'string') throw new Error('Expected a waterfall bar');
    const base = finite(bases[i]);
    return { name, delta: finite(delta), base, tip: base + finite(value), color, sourceRowIndex: rowIndex ? rowIndex(i) : sourceRowIndex };
  });
}

export class NativeAxisError extends Error {}

function axisFormatter(axis: CompiledVisual['option']['xAxis'] | CompiledVisual['option']['yAxis']) {
  if (!axis || Array.isArray(axis) || axis.type !== 'value') return;
  const formatter = axis.axisLabel?.formatter;
  if (typeof formatter !== 'function') return;
  const format = (value: number, index = 0) => {
    let label: unknown;
    try { label = formatter(value, index, undefined); }
    catch (cause) { throw new NativeAxisError('Governed axis formatter failed', { cause }); }
    if (typeof label !== 'string' && typeof label !== 'number') throw new NativeAxisError('Invalid governed axis label');
    return String(label);
  };
  // Every native value scale includes zero. Check it at the renderer seam,
  // then validate every size-dependent tick as the host is measured/resized.
  format(0);
  return format;
}

function axisCategories(axis: CompiledVisual['option']['xAxis'] | CompiledVisual['option']['yAxis'], count: number) {
  if (!axis || Array.isArray(axis) || axis.type !== 'category' || !Array.isArray(axis.data)
    || axis.data.length !== count) {
    throw new Error('Expected category labels for the compiled series');
  }
  const labels = Array.from(axis.data);
  if (!labels.every(label => typeof label === 'string')) throw new Error('Expected string category labels');
  return labels;
}

export interface TreeNode {
  value: number;
  children?: TreeNode[];
  index?: number;
}

function treeData(option: CompiledVisual['option']) {
  const labels: string[] = [], values: number[] = [];
  const leaves: { path: string[]; sourceRowIndex: unknown }[] = [];
  // Walk the compiler's tree so duplicate display paths have one winning leaf.
  function visit(items: unknown[], path: string[]): TreeNode[] {
    return items.map(item => {
      const { name, children, value, sourceRowIndex } = item as Record<string, unknown>;
      if (typeof name !== 'string') throw new Error('Expected treemap label');
      const names = [...path, name];
      if (Array.isArray(children)) {
        const nodes = visit(children, names);
        return { children: nodes, value: finite(nodes.reduce((sum, node) => sum + node.value, 0)) };
      }
      const index = labels.length;
      labels.push(names.join(' / '));
      leaves.push({ path: names, sourceRowIndex });
      values.push(finite(value));
      return { index, value: values[index]! };
    });
  }
  const nodes = visit(seriesData(option, 'treemap'), []);
  return { nodes, labels, values, leaves };
}

function sankeyData(option: CompiledVisual['option']) {
  const nodes = seriesData(option, 'sankey').map(node => {
    const name = (node as { name?: unknown }).name;
    if (typeof name !== 'string') throw new Error('Expected a flow node');
    return name;
  });
  const graph = Array.isArray(option.series) ? option.series[0] : undefined;
  if (graph?.type !== 'sankey' || !graph.links) throw new Error('Expected compiled flows');
  // Keep numeric identities and the compiler's summed duplicate pairs.
  const links = graph.links.map(link => {
    const source = finite(link.source), target = finite(link.target);
    if (nodes[source] === undefined || nodes[target] === undefined) throw new Error('Invalid flow endpoint');
    return { source, target, value: finite(link.value) };
  });
  return { nodes, links };
}

type ForecastPoint = { value: number; forecastKind: 'fit' | 'join' }
  | { value: number; forecastKind: 'future'; lower: number; upper: number };

interface NativeForecast {
  color: string;
  points: (ForecastPoint | null)[];
  band?: { lower: (number | null)[]; upper: (number | null)[] };
  dividerIndex?: number;
}

interface NativeSeries {
  /** Original position within this panel, retained through legend filtering. */
  index: number;
  /** A radar vertex, unlike its polygon, identifies a single table row. */
  rowIndices?: (number | undefined)[];
  name: string;
  color: string;
  values: (number | null)[];
  format: (value: number) => string;
  /** Compiled itemStyle overrides, in the same order as the displayed values. */
  colors?: (string | undefined)[];
  forecast?: NativeForecast;
}

function datumValue(datum: unknown): unknown {
  return datum && typeof datum === 'object' && 'value' in datum ? datum.value : datum;
}

// Rules have already run on source amounts. Only inspect the parent series
// for this panel, never the appended forecast segments or interval widths.
function conditionalColors(option: CompiledVisual['option'], kind: CompiledVisual['model']['kind'], series: NativeSeries[]) {
  const parents = kind === 'scatter' ? series.slice(0, 1) : series;
  parents.forEach((s, index) => {
    const type = kind === 'bar100' ? 'bar' : kind === 'area' ? 'line' : kind === 'combo' ? index ? 'line' : 'bar' : kind;
    const data = seriesData(option, type, index);
    if (data.length !== s.values.length) throw new Error('Expected one conditional datum per row');
    s.colors = Array.from(data, (datum, i) => {
      const value = datumValue(datum);
      if (kind === 'scatter' ? !Array.isArray(value) || series.some((m, j) => value[j] !== m.values[i]) : value !== s.values[i]) {
        throw new Error('Misaligned conditional datum');
      }
      if (!datum || typeof datum !== 'object' || !('itemStyle' in datum)) return;
      const style = datum.itemStyle;
      if (!style || typeof style !== 'object' || !('color' in style) || !colorValid(style.color)) {
        throw new Error('Invalid conditional color');
      }
      return style.color;
    });
  });
}

/** Keep display indices from the post-pass. The chronological join can be
 * earlier than the divider when the display is sorted or actuals are null. */
function forecastPoints(data: unknown[], actuals: NativeSeries, backward: number) {
  let joins = 0, fits = 0;
  const points = Array.from(data, (item, i): ForecastPoint | null => {
    const historical = i < actuals.values.length;
    if (historical && item === null) return null;
    if (!item || typeof item !== 'object') throw new Error('Expected a forecast point');
    const { value, forecastKind, lower, upper } = item as Record<string, unknown>;
    const v = finite(value);
    if (!historical && forecastKind === 'future') {
      const low = finite(lower), high = finite(upper);
      if (low > v || high < v) throw new Error('Forecast value outside its interval');
      return { value: v, forecastKind, lower: low, upper: high };
    }
    if (!historical || actuals.values[i] === null || lower !== undefined || upper !== undefined) {
      throw new Error('Invalid forecast point or interval');
    }
    if (forecastKind === 'join' && actuals.values[i] === v) joins++;
    else if (forecastKind === 'fit') fits++;
    else throw new Error('Expected a forecast fit or a join at its actual value');
    return { value: v, forecastKind };
  });
  if (joins !== 1 || fits > Math.max(0, backward - 1)) throw new Error('Invalid forecast join or fit count');
  return points;
}

function forecastBand(points: NativeForecast['points'], lo: unknown[], hi: unknown[]) {
  const lower: (number | null)[] = [], upper: (number | null)[] = [];
  for (const [i, point] of points.entries()) {
    if (!point || point.forecastKind === 'fit') {
      if (lo[i] !== null || hi[i] !== null) throw new Error('Unexpected forecast band over history');
      lower.push(null);
      upper.push(null);
      continue;
    }
    const base = finite(lo[i]), delta = finite(hi[i]);
    // Compare the stored delta directly so floating-point addition cannot
    // reject a valid interval. The SVG edge is the actual stacked sum.
    if (point.forecastKind === 'future' ? base !== point.lower || delta !== point.upper - point.lower
      : base !== point.value || delta !== 0) throw new Error('Forecast band disagrees with segment');
    lower.push(base);
    upper.push(finite(base + delta));
  }
  return { lower, upper };
}

/** All parent measures precede the optional, independently applied forecast
 * series. Consume each extra exactly once, including in small multiples. */
function attachForecasts({ model, option }: CompiledVisual, plots: PlotData[]) {
  const config = model.forecast;
  const series = option.series;
  if (!config?.enabled) {
    if (Array.isArray(series) && series.some(s => typeof s.id === 'string' && s.id.startsWith('forecast-'))) {
      throw new Error('Compiled forecast without an enabled configuration');
    }
    return;
  }
  const { periodsForward: forward, periodsBackward: backward } = config;
  if (![forward, backward].every(n => Number.isInteger(n) && n >= 0) || ![80, 90, 95].includes(config.predictionInterval)) {
    throw new Error('Invalid forecast horizon or prediction interval');
  }
  const count = model.measures.length;
  const parents = count * plots.length;
  if (!Array.isArray(series) || series.length < parents) throw new Error('Missing forecast parent series');
  if (Array.isArray(option.xAxis) !== !!model.facet || (Array.isArray(option.xAxis) && option.xAxis.length !== plots.length)) {
    throw new Error('Expected one forecast category axis per plot');
  }
  const extras = new Map<string, LineSeriesOption>();
  for (const s of series.slice(parents)) {
    if (s.type !== 'line' || typeof s.id !== 'string' || extras.has(s.id)) throw new Error('Invalid or duplicate forecast series');
    extras.set(s.id, s);
  }
  if (extras.size && (!model.dimensions[0]?.dateGranularity || !(forward || backward))) {
    throw new Error('Unexpected compiled forecast');
  }
  plots.forEach((plot, panel) => {
    const n = plot.categories.length;
    const axisIndex = model.facet ? panel : undefined;
    function take(id: string) {
      const s = extras.get(id);
      if (!s || !Array.isArray(s.data) || s.data.length !== n + forward
        || s.xAxisIndex !== axisIndex || s.yAxisIndex !== axisIndex) throw new Error(`Missing or misaligned ${id}`);
      extras.delete(id);
      return s;
    }
    plot.series.forEach((actuals, mi) => {
      const parent = series[panel * count + mi];
      if (parent?.type !== 'line' || parent.data?.length !== n || parent.id !== undefined
        || parent.xAxisIndex !== axisIndex || parent.yAxisIndex !== axisIndex) throw new Error('Misaligned forecast parent series');
      const suffix = `${panel}-${mi}`;
      if (!extras.has('forecast-seg-' + suffix)) return;
      const seg = take('forecast-seg-' + suffix);
      const color = seg.lineStyle?.color;
      if (seg.name !== actuals.name || seg.connectNulls !== false || seg.areaStyle || seg.stack || seg.lineStyle?.type !== 'dashed'
        || typeof color !== 'string') throw new Error('Expected a dashed forecast segment');
      const points = forecastPoints(seg.data!, actuals, backward);
      const forecast: NativeForecast = { color, points };
      if (forward) {
        const lo = take('forecast-band-lo-' + suffix), hi = take('forecast-band-hi-' + suffix);
        if ([lo, hi].some(s => !s.silent || s.symbol !== 'none' || s.lineStyle?.opacity !== 0 || s.markLine)
          || lo.stack !== 'forecast-band-' + suffix || hi.stack !== lo.stack || lo.areaStyle || hi.areaStyle?.color !== color
          || hi.areaStyle.opacity !== 0.16) throw new Error('Expected a matching forecast band pair');
        forecast.band = forecastBand(points, lo.data!, hi.data!);
      }
      if (forward && mi === 0) {
        const divider = seg.markLine;
        const marks = divider?.data;
        const mark = marks?.[0];
        if (divider?.lineStyle?.type !== 'solid' || divider.lineStyle.width !== 1 || divider.lineStyle.color !== '#98a4ab'
          || divider.label?.show !== false || marks?.length !== 1 || !mark || !('xAxis' in mark) || mark.xAxis !== n - 1) {
          throw new Error('Expected a forecast divider at the last actual category');
        }
        forecast.dividerIndex = mark.xAxis;
      } else if (seg.markLine) throw new Error('Unexpected forecast divider');
      actuals.forecast = forecast;
    });
    const axis = Array.isArray(option.xAxis) ? option.xAxis[panel] : option.xAxis;
    // The compiler may extend an axis even if no measure had enough history.
    const applied = plot.series.some(s => s.forecast);
    const extended = applied || (axis?.type === 'category' && axis.data?.length === n + forward);
    const labels = axisCategories(axis, extended ? n + forward : n);
    plot.categories = applied ? labels : labels.slice(0, n);
  });
  if (extras.size) throw new Error('Unpaired or unknown forecast series');
}

interface NativeTooltip {
  title: string;
  lines: string[];
}

/** Build text from the ordered cells, or from the exact aggregate the user
 * can point to. Panel rows retain their identities in the full table. */
function detailedTooltips({ model, table, tooltipExtras }: CompiledVisual, plot: PlotData,
  rows: Cell[][], indices?: Map<Cell[], number>): NativeTooltip[] | undefined {
  const { kind, tooltipDetail: detail, formatting, measures, dimensions } = model;
  if (!model.tooltip || detail?.type !== 'detailed' || !detailedTooltipKinds(kind)) return;
  const measure = measures[0]!, dimension = dimensions[0];
  const fields = [...dimensions, ...(model.breakdown ? [model.breakdown] : []), ...(model.facet ? [model.facet] : []), ...measures];
  const visible = (field: Field) => !detail.hiddenFields.includes(field.id);
  const name = (field: Field) => fieldName(field, formatting);
  const primary = detail.titleType === 'primaryValue';
  const title = (value: string, field = dimension ?? measure) => richTextEscape(primary ? value : name(field));
  const line = (label: string, value: Cell, field?: Field) => {
    const metric = field && formatting?.metricFormats?.[field.column];
    const text = formatMetric(value, metric) ?? displayCell(value);
    return `${richTextEscape(label)}: ${richTextEscape(text)}`;
  };
  const fieldLines = (values: Cell[], sourceIndex?: number) => {
    const lines = fields.flatMap((field, i) => {
      if (!visible(field)) return [];
      const sum = detail.aggregations && measures.includes(field) && !formatting?.metricFormats?.[field.column];
      return [line((sum ? 'Sum of ' : '') + name(field), values[i]!, field)];
    });
    if (sourceIndex !== undefined && model.tooltipExtraFields?.length) {
      if (!tooltipExtras || !table.rows[sourceIndex]) throw new Error('Missing compiled tooltip cells');
      // The compiler has already warned about unavailable columns. Only
      // available, query-aggregated cells are supplied, in declaration order.
      for (const { field, value } of tooltipExtras(sourceIndex)) {
        const extra = model.tooltipExtraFields.find(e => e.id === field.id);
        if (!extra) throw new Error('Unexpected tooltip field');
        const prefix = detail.aggregations ? TOOLTIP_AGGREGATION_WORD[extra.aggregation] + ' of ' : '';
        lines.push(line(prefix + (extra.label ?? name(field)), value, kind === 'treemap' ? undefined : field));
      }
    }
    return lines;
  };
  if (plot.tree) return plot.tree.leaves.map(({ path, sourceRowIndex }, i) => {
    if (typeof sourceRowIndex !== 'number' || !Number.isInteger(sourceRowIndex) || !rows[sourceRowIndex]
      || path.length !== dimensions.length) throw new Error('Missing treemap tooltip source');
    return { title: title(path[0]!), lines: fieldLines([...path, plot.tree!.values[i]!], sourceRowIndex) };
  });
  if (plot.waterfall) return plot.waterfall.map(({ name, delta, sourceRowIndex }) => {
    if (sourceRowIndex === undefined) return { title: richTextEscape(`${name}: ${delta}`), lines: [] };
    if (typeof sourceRowIndex !== 'number' || !Number.isInteger(sourceRowIndex) || !rows[sourceRowIndex]) {
      throw new Error('Missing waterfall tooltip source');
    }
    return { title: title(name), lines: fieldLines(rows[sourceRowIndex], sourceRowIndex) };
  });
  if (plot.sankey) {
    const { links, nodes } = plot.sankey;
    return links.map(({ source, target, value }, i) => ({
      title: title(plot.categories[i]!), lines: fieldLines([nodes[source]!, nodes[target]!, value]),
    }));
  }
  if (plot.radar) return plot.series.map((polygon, j) => {
    const metric = measures[j % measures.length]!, group = dimensions[1];
    const label = group && !visible(group) ? name(metric) : polygon.name;
    const lines = visible(dimension!) && visible(metric)
      ? polygon.values.map((v, i) => line(plot.radar![i]!.name, v, metric)) : [];
    return { title: title(label), lines };
  });
  if (kind === 'histogram') return plot.categories.map((bin, i) => ({
    title: title(bin, measure), lines: [
      ...(visible(measure) ? [line(name(measure), bin)] : []),
      line('Frequency', plot.series[0]!.values[i]!),
    ],
  }));
  if (kind === 'box') return plot.categories.map((category, i) => {
    const lines = dimension && visible(dimension) ? [line(name(dimension), category)] : [];
    if (visible(measure)) ['min', 'Q1', 'median', 'Q3', 'max'].forEach((stat, j) => {
      const value = plot.series[j]!.values[i];
      if (value != null) lines.push(line(name(measure) + ' ' + stat, value, measure));
    });
    return { title: title(category), lines };
  });
  return rows.map((row, i) => {
    const index = indices ? indices.get(row) : i;
    if (index === undefined || row.length !== fields.length) throw new Error('Misaligned detailed tooltip row');
    return { title: title(dimension ? displayCell(row[0]!) : name(measure)), lines: fieldLines(row, index) };
  });
}

function supported({ kind, dimensions, measures }: CompiledVisual['model']) {
  const d = dimensions.length, m = measures.length;
  switch (kind) {
    case 'bar': case 'line': case 'area': case 'bar100': return d === 1 && m >= 1;
    case 'filledMap': case 'waterfall': case 'pie': case 'funnel': return d === 1 && m === 1;
    case 'box': case 'treemap': return d >= 1 && m === 1;
    case 'radar': return (d === 1 || d === 2) && m >= 1;
    case 'pointMap': case 'sankey': case 'heatmap': return d === 2 && m === 1;
    case 'scatter': return d <= 1 && m >= 2 && m <= 3;
    case 'histogram': return d <= 1 && m === 1;
    case 'combo': return d === 1 && m >= 2;
    case 'gauge': return d === 0 && m === 1;
    default: return false;
  }
}

/** The compiler already ordered, aggregated and validated the cells.
 * Read the resolved theme from the option, including embed and visual overrides.
 * No runtime compiler, chart library, or second query in the renderer. */
export function nativeChart(compiled: CompiledVisual): NativeChart {
  const { model, option, table } = compiled;
  const { kind, formatting } = model;
  const unsupportedFacet = (model.facet || model.multiplesOptions) && !FACETED_KINDS.includes(kind);
  if (formatting?.rules?.length && !hasConditionalColors(kind)) {
    throw new Error(`Native SVG does not support conditional formatting on ${kind}`);
  }
  if (model.forecast?.enabled && kind !== 'line' && kind !== 'area') {
    throw new Error(`Native SVG does not support forecasts on ${kind}`);
  }
  if (model.referenceLines?.length && !hasReferenceLines(kind)) {
    throw new Error(`Native SVG does not support reference lines on ${kind}`);
  }
  if (!supported(model) || unsupportedFacet) {
    throw new Error(`Native SVG does not support this ${kind} configuration`);
  }

  const offset = model.dimensions.length + (model.breakdown ? 1 : 0);
  const { facet, multiplesOptions, ...plain } = model;
  if (!facet) {
    const chart: PlotData = plotData(compiled, offset);
    chart.tooltips = detailedTooltips(compiled, chart, table.rows);
    attachForecasts(compiled, [chart]);
    return chart;
  }

  // The compiler has already sorted and limited the table. Keep typed facet
  // keys (including null) separate even when their display strings coincide.
  const groups = groupRowsByFacet(table.rows, facet, row => row[offset]!);
  const { title, series } = option;
  if (!Array.isArray(title) || !Array.isArray(series)) throw new Error('Expected compiled panels');
  const count = model.measures.length;
  // A retained literal Other and a synthetic Other share a table key. Limited
  // rows arrive in panel order, so the first series gives the exact boundary.
  if (model.facetLimit?.includeOther) {
    const index = groups.findIndex(group => group.value === 'Other');
    const first = index >= 0 && series[index * count];
    if (first && 'data' in first && Array.isArray(first.data)) {
      const rows = groups[index]!.rows.splice(first.data.length);
      if (rows.length) groups.push({ value: 'Other', rows });
    }
  }
  const { shown, ...grid } = facetLayout(groups, multiplesOptions, '', () => {});
  if (title.length !== shown.length || (!model.forecast?.enabled && series.length !== shown.length * count)) {
    throw new Error('Expected one series set per panel');
  }
  const root = plotData({ ...compiled, table: { columns: table.columns, rows: [] } }, offset + 1);
  const colors = new Map<string, string>();
  const pieLegend = new Map<string, string>();
  const indices = compiled.tooltipExtras ? new Map(table.rows.map((row, i) => [row, i])) : undefined;
  const panels = shown.map(({ rows }, i) => {
    const name = title[i]?.text;
    if (typeof name !== 'string') throw new Error('Expected a panel title');
    const measures = series.slice(i * count, (i + 1) * count);
    if (measures.some(s => !('data' in s) || !Array.isArray(s.data) || s.data.length !== rows.length)) {
      throw new Error('Expected one datum per panel row');
    }
    const chart: PlotData = plotData({
      ...compiled, model: { ...plain, legend: false }, table: { columns: table.columns, rows },
      option: { ...option, series: measures,
        xAxis: Array.isArray(option.xAxis) ? option.xAxis[i] : option.xAxis,
        yAxis: Array.isArray(option.yAxis) ? option.yAxis[i] : option.yAxis,
      },
    }, offset + 1, colors);
    chart.tooltips = detailedTooltips(compiled, chart, rows, indices);
    if (kind === 'pie') {
      chart.categories.forEach((category, index) => {
        if (!pieLegend.has(category)) pieLegend.set(category, chart.color(index));
      });
    } else if (!model.forecast?.enabled) {
      // The two compiler paths format numeric categories differently. Read
      // their exact display strings and verify every axis before rendering.
      const axes = model.horizontal ? option.yAxis : option.xAxis;
      if (!Array.isArray(axes)) throw new Error('Expected panel category axes');
      chart.categories = axisCategories(axes[i], rows.length);
    }
    return { title: name, chart, rows };
  });
  attachForecasts(compiled, panels.map(panel => panel.chart));
  if (kind === 'pie' && model.legend) root.legend = Array.from(pieLegend, ([name, color]) => ({ name, color }));
  return { ...root, grid, panels };
}

function plotData({ model, option, table, state, waterfallRowIndex }: CompiledVisual, offset: number, sharedPalette?: Map<string, string>) {
  const { kind, formatting } = model;
  // A markLine is repeated on every compiled measure. Draw it once per plot.
  const referenceLines = (model.referenceLines ?? []).map(({ value, label, color }) => ({
    value: finite(value), label: label || String(value), color,
  }));
  const palette = Array.isArray(option.color) && option.color.length && option.color.every(c => typeof c === 'string')
    ? option.color : LIGHT_THEME.palette;
  const paletteColor = (index: number) => palette[index % palette.length]!;
  const style = option.textStyle;
  const theme = {
    text: typeof style?.color === 'string' ? style.color : LIGHT_THEME.textColor,
    surface: typeof option.backgroundColor === 'string' ? option.backgroundColor : LIGHT_THEME.surface,
    font: style?.fontFamily ?? LIGHT_THEME.fontFamily,
    size: formatting?.fontSize ?? 12,
  };
  let categories = table.rows.map(([value]) => !offset ? '' : typeof value === 'number' ? number.format(value) : String(value ?? '(null)'));
  let series: NativeSeries[] = model.measures.map((field, index) => {
    const metric = formatting?.metricFormats?.[field.column];
    const decimals = metric?.decimalPlaces ?? formatting?.decimalPlaces;
    const format = new Intl.NumberFormat('en-US', {
      style: metric?.style === 'number' ? 'decimal' : metric?.style,
      currency: metric?.currency, minimumFractionDigits: decimals, maximumFractionDigits: decimals ?? 12,
    });
    return {
      index: kind === 'waterfall' ? 1 : index, name: table.columns[index + offset]!, color: paletteColor(index), format: format.format,
      values: table.rows.map(row => {
        const value = row[index + offset];
        if (typeof value !== 'number' && value !== null) throw new Error('Expected a numeric measure');
        return value;
      }),
    };
  });
  if (kind === 'histogram') {
    const counts = seriesData(option, 'bar').map(finite);
    categories = axisCategories(option.xAxis, counts.length);
    series[0] = { index: 0, name: 'Frequency', values: counts, color: paletteColor(0), format: number.format };
  }
  const coordinates = kind === 'pointMap' ? table.rows.map(([lat, lon]) => ({
    lat: finite(lat), lon: finite(lon),
  })) : undefined;
  if (coordinates) categories = coordinates.map(({ lat, lon }) => `${lat}°, ${lon}°`);
  const countries = kind === 'filledMap' ? new Map(categories.map((name, i) => {
    if (!countryNames.has(name)) throw new Error('Expected a country on the bundled map');
    return [name, i];
  })) : undefined;
  const sankey = kind === 'sankey' ? sankeyData(option) : undefined;
  if (sankey) {
    categories = sankey.links.map(l => `${sankey.nodes[l.source]} → ${sankey.nodes[l.target]}`);
    series[0]!.values = sankey.links.map(l => l.value);
  }
  const radar = kind === 'radar' && !Array.isArray(option.radar) ? option.radar?.indicator?.map(axis => ({
    name: String(axis.name), min: finite(axis.min), max: finite(axis.max),
  })) : undefined;
  if (kind === 'radar') {
    if (!radar || !Array.isArray(option.series)) throw new Error('Expected radar axes and polygons');
    categories = radar.map(axis => axis.name);
    // Match the compiler's typed first-appearance order on both axes.
    const axes = [...new Set(table.rows.map(row => row[0]!))];
    const groups = new Map<Cell, Map<Cell, number>>();
    table.rows.forEach((row, index) => {
      const group = model.dimensions.length > 1 ? row[1]! : null;
      if (!groups.has(group)) groups.set(group, new Map());
      groups.get(group)!.set(row[0]!, index);
    });
    const byGroup = [...groups.values()];
    const metrics = series;
    series = option.series.map((_, i) => {
      const polygon = seriesData(option, 'radar', i)[0] as Record<string, unknown>;
      if (typeof polygon.name !== 'string' || !Array.isArray(polygon.value) || polygon.value.length !== radar.length) {
        throw new Error('Expected a value per radar axis');
      }
      const byAxis = byGroup[Math.floor(i / metrics.length)];
      return { ...metrics[i % metrics.length]!, index: i, rowIndices: axes.map(axis => byAxis?.get(axis)), color: paletteColor(i), name: polygon.name,
        values: polygon.value.map(v => v === null ? null : finite(v)) };
    });
  }
  if (kind === 'box') {
    // Transpose the compiler's five-number summaries into tooltip rows.
    // A group without observations is five '-' sentinels, never five zeros.
    const summaries = seriesData(option, 'boxplot').map(datum => {
      if (!Array.isArray(datum) || datum.length !== 5) throw new Error('Expected five-number summary');
      return datum.every(n => n === '-') ? null : datum.map(finite);
    });
    categories = axisCategories(option.xAxis, summaries.length);
    const measure = series[0]!;
    series = ['Min', 'Q1', 'Median', 'Q3', 'Max'].map((name, i) => ({
      ...measure, name, values: summaries.map(summary => summary?.[i] ?? null),
    }));
  }
  const tree = kind === 'treemap' ? treeData(option) : undefined;
  if (tree) {
    categories = tree.labels;
    series[0]!.values = tree.values;
  }
  const heatmap = kind === 'heatmap' ? table.rows.map(([row, column]) =>
    [String(row ?? '(null)'), String(column ?? '(null)')] as const) : undefined;
  if (heatmap) categories = heatmap.map(pair => pair.join(' · '));
  const waterfall = kind === 'waterfall' ? waterfallBars(option, waterfallRowIndex) : undefined;
  if (waterfall) {
    categories = waterfall.map(bar => bar.name);
    series[0]!.values = waterfall.map(bar => bar.delta);
  }
  if (kind === 'bar100' && !model.facet) {
    // The accessible table holds source amounts. The compiler's series
    // already normalize within a category, including its zero-total rule.
    const stacks = option.series;
    if (!Array.isArray(stacks) || stacks.length !== series.length) throw new Error('Expected percent stacks');
    series.forEach((s, i) => {
      const stack = stacks[i];
      if (stack?.type !== 'bar' || stack.data?.length !== categories.length) throw new Error('Expected percent bars');
      s.values = stack.data.map(datum => {
        const n = datumValue(datum);
        if (typeof n !== 'number' || !(n >= 0 && n <= 100)) throw new Error('Expected percentage');
        return n;
      });
      s.format = value => percent(value / 100);
    });
  }
  if (formatting?.rules?.length && !model.facet) conditionalColors(option, kind, series);
  const groups = new Map<unknown, number>();
  const pointColors = kind === 'scatter' ? table.rows.map((row, i) => {
    if (series[0]!.colors) return series[0]!.colors[i] ?? series[0]!.color;
    const key = offset ? row[0] : null;
    if (!groups.has(key)) groups.set(key, groups.size);
    return paletteColor(groups.get(key)!);
  }) : undefined;
  // Pie and funnel pick a palette entry by name only for unstyled
  // datums. A rule on one slice must not shift the remaining palette.
  let color = paletteColor;
  if ((kind === 'pie' || kind === 'funnel') && (sharedPalette || series[0]!.colors)) {
    const byName = sharedPalette ?? new Map<string, string>();
    const fills = categories.map((name, i) => {
      const override = series[0]!.colors?.[i];
      if (override) return override;
      const key = name || String(i);
      if (!byName.has(key)) byName.set(key, paletteColor(byName.size));
      return byName.get(key)!;
    });
    color = index => fills[index]!;
  }
  // In the compiler both radii are percentages of the same half-dimension.
  const hole = Number.parseFloat(model.innerRadius) / 70;
  const legend = kind === 'pie' ? categories.map((name, i) => ({ name, color: color(i) })) : series;
  const formatX = axisFormatter(option.xAxis), formatY = axisFormatter(option.yAxis);
  const total = kind === 'pie' || kind === 'funnel' ? shareTotal(series[0]!.values) : undefined;
  return { model, state, theme, categories, series, total, formatX, formatY, referenceLines, hole, waterfall, pointColors, heatmap, tree, radar, sankey, countries, coordinates, legend: model.legend && (FACETED_KINDS.includes(kind) || ['histogram', 'radar', 'waterfall', 'sankey'].includes(kind)) ? legend : [], color };
}

type PlotData = ReturnType<typeof plotData> & { tooltips?: NativeTooltip[] };
export type NativeChart = PlotData & {
  grid?: Omit<FacetLayout, 'shown'>;
  panels?: { title: string; chart: PlotData; rows: Cell[][] }[];
};

/** Filter before layout so stacks, scales and forecast bands use only the
 * visible measures. Leave the legend and all source indices intact. */
export function visibleChart(chart: NativeChart, hidden: ReadonlySet<string>): NativeChart {
  if (!hidden.size || !chart.legend.length) return chart;
  function visible(plot: PlotData): PlotData {
    if (plot.model.kind === 'pie') {
      const measure = plot.series[0]!;
      const values = measure.values.map((value, i) => hidden.has(plot.categories[i]!) ? null : value);
      return { ...plot, series: [{ ...measure, values }], total: shareTotal(values) };
    }
    const series = plot.series.filter(s => !hidden.has(s.name));
    const tooltips = plot.radar && plot.tooltips ? plot.tooltips.filter((_, j) => !hidden.has(plot.series[j]!.name)) : plot.tooltips;
    return { ...plot, series, tooltips, referenceLines: series.length ? plot.referenceLines : [],
      waterfall: series.length ? plot.waterfall : undefined };
  }
  return chart.panels
    ? { ...chart, panels: chart.panels.map(panel => ({ ...panel, chart: visible(panel.chart) })) }
    : visible(chart);
}
