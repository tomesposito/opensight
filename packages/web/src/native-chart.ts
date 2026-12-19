import type { CompiledVisual } from './compiler.js';
import { FACETED_KINDS, facetLayout, groupRowsByFacet, type FacetLayout } from './facet-layout.js';
import { hasReferenceLines } from './formatting.js';
import { countryNames } from './geo/world.js';
import { LIGHT_THEME } from './themes.js';

// Match displayCell's precision without pulling the compiler into this bundle.
const number = new Intl.NumberFormat('en-US', { maximumFractionDigits: 12 });

export const percent = new Intl.NumberFormat('en-US', { style: 'percent', maximumFractionDigits: 1 }).format;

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
function waterfallBars(option: CompiledVisual['option']) {
  const bases = seriesData(option, 'bar');
  return seriesData(option, 'bar', 1).map((item, i) => {
    const { name, delta, itemStyle, value } = item as Record<string, unknown>;
    const color = (itemStyle as { color?: unknown })?.color;
    if (typeof name !== 'string' || typeof color !== 'string') throw new Error('Expected a waterfall bar');
    const base = finite(bases[i]);
    return { name, delta: finite(delta), base, tip: base + finite(value), color };
  });
}

function axisCategories(axis: CompiledVisual['option']['xAxis'] | CompiledVisual['option']['yAxis'], count: number) {
  if (!axis || Array.isArray(axis) || axis.type !== 'category' || !Array.isArray(axis.data)
    || axis.data.length !== count || !axis.data.every(label => typeof label === 'string')) {
    throw new Error('Expected category labels for the compiled series');
  }
  return axis.data;
}

export interface TreeNode {
  value: number;
  children?: TreeNode[];
  index?: number;
}

function treeData(option: CompiledVisual['option']) {
  const labels: string[] = [], values: number[] = [];
  // Walk the compiler's tree so duplicate display paths have one winning leaf.
  function visit(items: unknown[], path: string[]): TreeNode[] {
    return items.map(item => {
      const { name, children, value } = item as Record<string, unknown>;
      if (typeof name !== 'string') throw new Error('Expected treemap label');
      const names = [...path, name];
      if (Array.isArray(children)) {
        const nodes = visit(children, names);
        return { children: nodes, value: finite(nodes.reduce((sum, node) => sum + node.value, 0)) };
      }
      const index = labels.length;
      labels.push(names.join(' / '));
      values.push(finite(value));
      return { index, value: values[index]! };
    });
  }
  const nodes = visit(seriesData(option, 'treemap'), []);
  return { nodes, labels, values };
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

interface NativeSeries {
  name: string;
  color: string;
  values: (number | null)[];
  format: (value: number) => string;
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
  // A governed value axis has a compiler formatter that plain native ticks
  // cannot reproduce. The percent axis uses a literal format instead.
  const governed = [option.xAxis, option.yAxis].flat().some(axis =>
    axis?.type === 'value' && typeof axis.axisLabel?.formatter === 'function');
  const unsupportedFacet = (model.facet || model.multiplesOptions) && !FACETED_KINDS.includes(kind);
  if (!supported(model) || unsupportedFacet || governed || model.forecast?.enabled
    || (model.referenceLines?.length && !hasReferenceLines(kind))
    || formatting?.rules?.length || model.tooltipDetail?.type === 'detailed') {
    throw new Error(`Native SVG does not support this ${kind} configuration`);
  }

  const offset = model.dimensions.length + (model.breakdown ? 1 : 0);
  const { facet, multiplesOptions, ...plain } = model;
  if (!facet) return plotData(compiled, offset);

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
  if (title.length !== shown.length || series.length !== shown.length * count) throw new Error('Expected one series set per panel');
  const root = plotData({ ...compiled, table: { columns: table.columns, rows: [] } }, offset + 1);
  const colors = new Map<string, string>();
  const panels = shown.map(({ rows }, i) => {
    const name = title[i]?.text;
    if (typeof name !== 'string') throw new Error('Expected a panel title');
    const measures = series.slice(i * count, (i + 1) * count);
    if (measures.some(s => !('data' in s) || !Array.isArray(s.data) || s.data.length !== rows.length)) {
      throw new Error('Expected one datum per panel row');
    }
    const chart = plotData({
      ...compiled, model: { ...plain, legend: false }, table: { columns: table.columns, rows },
      option: { ...option, series: measures },
    }, offset + 1);
    if (kind === 'pie') {
      for (const category of chart.categories) {
        if (!colors.has(category)) colors.set(category, root.color(colors.size));
      }
      chart.color = index => colors.get(chart.categories[index]!)!;
    } else {
      // The two compiler paths format numeric categories differently. Read
      // their exact display strings and verify every axis before rendering.
      const axes = model.horizontal ? option.yAxis : option.xAxis;
      if (!Array.isArray(axes)) throw new Error('Expected panel category axes');
      chart.categories = axisCategories(axes[i], rows.length);
    }
    return { title: name, chart };
  });
  if (kind === 'pie' && model.legend) root.legend = Array.from(colors, ([name, color]) => ({ name, color }));
  return { ...root, grid, panels };
}

function plotData({ model, option, table, state }: CompiledVisual, offset: number) {
  const { kind, formatting } = model;
  // A markLine is repeated on every compiled measure. Draw it once per plot.
  const referenceLines = (model.referenceLines ?? []).map(({ value, label, color }) => ({
    value: finite(value), label: label || String(value), color,
  }));
  const palette = Array.isArray(option.color) && option.color.length && option.color.every(c => typeof c === 'string')
    ? option.color : LIGHT_THEME.palette;
  const color = (index: number) => palette[index % palette.length]!;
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
      name: table.columns[index + offset]!, color: color(index), format: format.format,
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
    series[0] = { name: 'Frequency', values: counts, color: color(0), format: number.format };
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
    const metrics = series;
    series = option.series.map((_, i) => {
      const polygon = seriesData(option, 'radar', i)[0] as Record<string, unknown>;
      if (typeof polygon.name !== 'string' || !Array.isArray(polygon.value) || polygon.value.length !== radar.length) {
        throw new Error('Expected a value per radar axis');
      }
      return { ...metrics[i % metrics.length]!, color: color(i), name: polygon.name,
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
  const groups = new Map<unknown, number>();
  const pointColors = kind === 'scatter' ? table.rows.map(row => {
    const key = offset ? row[0] : null;
    if (!groups.has(key)) groups.set(key, groups.size);
    return color(groups.get(key)!);
  }) : undefined;
  const waterfall = kind === 'waterfall' ? waterfallBars(option) : undefined;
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
      s.values = stack.data.map(n => {
        if (typeof n !== 'number' || !(n >= 0 && n <= 100)) throw new Error('Expected percentage');
        return n;
      });
      s.format = value => percent(value / 100);
    });
  }
  // In the compiler both radii are percentages of the same half-dimension.
  const hole = Number.parseFloat(model.innerRadius) / 70;
  const legend = kind === 'pie' ? categories.map((name, i) => ({ name, color: color(i) })) : series;
  return { model, state, theme, categories, series, referenceLines, hole, waterfall, pointColors, heatmap, tree, radar, sankey, countries, coordinates, legend: model.legend && !waterfall && kind !== 'box' ? legend : [], color };
}

type PlotData = ReturnType<typeof plotData>;
export type NativeChart = PlotData & {
  grid?: Omit<FacetLayout, 'shown'>;
  panels?: { title: string; chart: PlotData }[];
};
