import type { EChartsOption, RadarSeriesOption, SeriesOption, TreemapSeriesOption } from 'echarts';
import { fieldName } from './formatting.js';
import type { AnalysisTheme } from './themes.js';
import type { Cell, Field, Row, VisualModel } from './model.js';
import { countryNames, WORLD_MAP } from './geo/world.js';
import { facetLayout, facetTitles, groupRowsByFacet, type FacetGroup } from './facet-layout.js';

type CellReader = (row: Row, field: Field) => Cell;
type NumberReader = (row: Row, field: Field) => number | null;
const label = (v: Cell) => v === null ? '(null)' : String(v);
// ECharts uses graph IDs as default labels and numeric link endpoints in its
// tooltip. Display the raw names instead, keeping internal identities private.
const sankeyName = (params: { data?: unknown }): string => params.data && typeof params.data === 'object' && 'name' in params.data ? String(params.data.name) : '';
const sankeyTooltip = (params: { data?: unknown; value?: unknown }): string => `${sankeyName(params)}: ${String(params.value ?? '')}`;
const waterfallLabel = (params: { data?: unknown }): string => params.data && typeof params.data === 'object' && 'delta' in params.data ? String(params.data.delta) : '';
const waterfallTooltip = (params: { data?: unknown; name?: string }): string => `${params.name ?? ''}: ${waterfallLabel(params)}`;
const quartile = (values: number[], p: number): number => {
  const position = (values.length - 1) * p, lo = Math.floor(position), hi = Math.ceil(position);
  return values[lo]! * (1 - position + lo) + values[hi]! * (position - lo);
};
/** Distributions describe supplied result values; they never pretend to recover raw observations. */
export function compileExtra(model: VisualModel, rows: Row[], cell: CellReader, number: NumberReader, option: EChartsOption, fail: (message: string) => never,
  context?: { path: string; theme: AnalysisTheme; warn: (message: string) => void; facetGroups?: FacetGroup[]; waterfallRows?: (number | undefined)[] }): Row[][] | undefined {
  const names = rows.map(r => model.dimensions[0] ? label(cell(r, model.dimensions[0])) : '');
  const values = (i = 0) => rows.map(r => number(r, model.measures[i]!));
  const nonnegative = (r: Row, i = 0): number => {
    const n = number(r, model.measures[i]!);
    if (n === null || n < 0) fail(`${model.kind} requires nonnegative, non-null values`);
    return n;
  };
  const scale = (data: number[]) => ({ min: Math.min(0, ...data), max: Math.max(1, ...data), calculable: false, orient: 'horizontal' as const, bottom: 0, left: 'center' });
  option.tooltip = { show: model.tooltip, trigger: 'item', renderMode: 'richText', confine: true };
  const axes = () => {
    option.grid = { left: 50, right: 24, top: 35, bottom: 55, containLabel: true };
    option.xAxis = { type: 'category', data: names };
    option.yAxis = { type: 'value' };
  };
  if (['area', 'combo', 'bar100'].includes(model.kind)) {
    const percent = model.kind === 'bar100';
    const panelParts = (panelRows: Row[], panelIndex?: number) => {
      const dim = model.dimensions[0];
      const names = panelRows.map(r => dim ? label(cell(r, dim)) : '');
      const values = (i = 0) => panelRows.map(r => number(r, model.measures[i]!));
      const totals = percent ? panelRows.map(r => model.measures.reduce((sum, _, i) => sum + nonnegative(r, i), 0)) : [];
      if (totals.some(n => !Number.isFinite(n))) fail('percentage total must be finite');
      const valueAxis = { type: 'value' as const, ...(percent ? { min: 0, max: 100, axisLabel: { formatter: '{value}%' } } : {}) };
      const xAxis = model.horizontal ? valueAxis : { type: 'category' as const, data: names };
      const yAxis = model.horizontal ? { type: 'category' as const, data: names, inverse: true } : valueAxis;
      // ECharts accumulates a named stack across grids, even on separate axes.
      const stack = panelIndex === undefined ? 'percent' : `percent-${panelIndex}`;
      const series = model.measures.map((f, i): SeriesOption => {
        const data = values(i).map((n, j) => percent ? totals[j] ? (n! / totals[j]!) * 100 : 0 : n);
        return percent || model.kind === 'combo' && i === 0 ? { type: 'bar', name: fieldName(f, model.formatting), data, ...(percent ? { stack } : {}), label: { show: model.labels }, barMaxWidth: 72 }
          : { type: 'line', name: fieldName(f, model.formatting), data, connectNulls: false, ...(model.kind === 'area' ? { areaStyle: { opacity: 0.3 } } : {}), label: { show: model.labels } };
      });
      return { xAxis, yAxis, series };
    };
    if (model.facet && context) {
      // Small multiples: one panel per facet value on a grid.
      const opts = model.multiplesOptions;
      const { shown, cols, topPad, cellW, cellH } =
        facetLayout(context.facetGroups ?? groupRowsByFacet(rows, model.facet, cell), opts, context.path, context.warn);
      const inset = opts?.gutter ? 1.5 : 0;
      option.grid = shown.map((_, i) => {
        const c = i % cols, r = Math.floor(i / cols);
        const chrome = opts && (opts.border.enabled || opts.background);
        return {
          show: !!chrome,
          left: `${(c * cellW + inset).toFixed(2)}%`, top: `${(topPad + r * cellH + inset).toFixed(2)}%`,
          width: `${(cellW - inset * 2).toFixed(2)}%`, height: `${(cellH - inset * 2).toFixed(2)}%`,
          outerBoundsMode: 'same', outerBoundsContain: 'axisLabel',
          // Panel chrome: border/background piggyback on the layout grid.
          ...(chrome ? {
            backgroundColor: opts.background ? '#f4f6f8' : 'transparent',
            borderWidth: opts.border.enabled ? opts.border.widthPx : 0,
            borderColor: opts.border.color,
          } : {}),
        };
      });
      const panels = shown.map((group, i) => panelParts(group.rows, i));
      option.xAxis = panels.map((panel, i) => ({ ...panel.xAxis, gridIndex: i }));
      option.yAxis = panels.map((panel, i) => ({ ...panel.yAxis, gridIndex: i }));
      option.series = panels.flatMap((panel, i) => panel.series.map(s => ({ ...s, xAxisIndex: i, yAxisIndex: i })));
      option.title = facetTitles(shown, opts, cols, cellH, topPad, context.theme, label);
      option.legend = { show: model.legend, bottom: 0 };
      return shown.map(group => group.rows);
    }
    const { xAxis, yAxis, series } = panelParts(rows);
    option.grid = { left: 50, right: 24, top: 35, bottom: 55, containLabel: true };
    option.xAxis = xAxis;
    option.yAxis = yAxis;
    option.legend = { show: model.legend, bottom: 0 };
    option.series = series;
    return undefined;
  } else if (model.kind === 'waterfall') {
    if (model.dimensions.length !== 1) fail('WATERFALL_CATEGORY_REQUIRED: expected exactly one Categories dimension');
    const measure = model.measures[0];
    if (!measure || model.measures.length !== 1) fail('WATERFALL_VALUES_REQUIRED: expected exactly one Values measure');
    const assist: number[] = [];
    const axisNames: string[] = [];
    let running = 0;
    // Clicks and detailed tooltips need a source row. Only bars that are
    // exactly one row carry an index (treemap/wordCloud precedent). Subtotal,
    // Other and Total bars aggregate rows and keep the basic tooltip.
    const detailed = model.tooltipDetail?.type === 'detailed';
    const pushBar = (name: string, base: number, height: number, delta: number, color: string, sourceRowIndex?: number) => {
      assist.push(base); axisNames.push(name);
      // Selection also works with basic or disabled tooltips. Keep the
      // lookup separate so only detailed tooltip data exposes an index.
      context?.waterfallRows?.push(sourceRowIndex);
      return { name, value: height, delta, itemStyle: { color }, ...(detailed && sourceRowIndex !== undefined ? { sourceRowIndex } : {}) };
    };
    const finite = (value: number) => { if (!Number.isFinite(value)) fail('WATERFALL_TOTAL_OVERFLOW: running totals must be finite'); };
    let data: { name: string; value: number; delta: number; itemStyle: { color: string }; sourceRowIndex?: number }[];
    if (!model.breakdown) {
      // Deliberate OpenSight semantics: start at zero, retain supplied (or explicit
      // field-sort) order, and append one Total. Native starting values,
      // intermediate totals, color configuration and category limits are rejected.
      data = rows.map((row, i) => {
        const delta = number(row, measure);
        if (delta === null) fail('WATERFALL_VALUE_INVALID: deltas must be finite, non-null numbers');
        const previous = running;
        running += delta;
        finite(running);
        const bar = pushBar(names[i]!, Math.min(previous, running), Math.abs(delta), delta, delta < 0 ? '#d64545' : '#2e8b57', i);
        return bar;
      });
      if (rows.length) {
        data.push(pushBar('Total', Math.min(0, running), Math.abs(running), running, '#2673c9'));
      }
    } else {
      // QuickSight breakdown parity (matches the AWS waterfall docs reference):
      // the first category renders as a subtotal from zero; every later
      // category decomposes into its breakdown values' floating delta bars,
      // then renders its subtotal from zero. The final category's subtotal is
      // the total, so no extra Total bar is appended. Breakdown values order
      // by first appearance; missing (category, breakdown) pairs render no
      // bar. Delta colors keep the OpenSight green/red sign convention rather
      // than QuickSight's uniform navy; totals keep the OpenSight blue.
      const category = model.dimensions[0]!, breakdown = model.breakdown;
      const categories: string[] = [];
      const catIndex = new Map<string, number>();
      const breakdownOrder: string[] = [];
      const seenBreakdown = new Set<string>();
      const deltaOf = new Map<string, number>();
      const rowIndexOf = new Map<string, number>();
      rows.forEach((row, rowIndex) => {
        const c = label(cell(row, category)), b = label(cell(row, breakdown));
        if (!catIndex.has(c)) { catIndex.set(c, categories.length); categories.push(c); }
        if (!seenBreakdown.has(b)) { seenBreakdown.add(b); breakdownOrder.push(b); }
        const delta = number(row, measure);
        if (delta === null) fail('WATERFALL_VALUE_INVALID: deltas must be finite, non-null numbers');
        const key = JSON.stringify([c, b]);
        deltaOf.set(key, delta);
        rowIndexOf.set(key, rowIndex);
      });
      data = [];
      if (categories.length) {
        // BreakdownItemsLimit parity: keep the top-N breakdown values in
        // first-appearance order. The rest roll into one per-category "Other"
        // delta bar when includeOther (fixed English label, pie-slice
        // precedent), and are dropped entirely when EXCLUDE.
        const limit = model.breakdownLimit;
        const keptOrder = limit ? breakdownOrder.slice(0, limit.count) : breakdownOrder;
        const restOrder = limit ? breakdownOrder.slice(limit.count) : [];
        const restDeltaFor = (c: string): number | undefined => {
          let sum = 0, found = false;
          for (const b of restOrder) {
            const delta = deltaOf.get(JSON.stringify([c, b]));
            if (delta === undefined) continue;
            found = true; sum += delta;
          }
          return found ? sum : undefined;
        };
        let subtotal = 0;
        for (const b of keptOrder) subtotal += deltaOf.get(JSON.stringify([categories[0], b])) ?? 0;
        if (limit?.includeOther) subtotal += restDeltaFor(categories[0]!) ?? 0;
        running = subtotal; finite(running);
        data.push(pushBar(categories[0]!, Math.min(0, subtotal), Math.abs(subtotal), subtotal, '#2673c9'));
        for (let i = 1; i < categories.length; i++) {
          const c = categories[i]!;
          for (const b of keptOrder) {
            const key = JSON.stringify([c, b]);
            const delta = deltaOf.get(key);
            if (delta === undefined) continue;
            const previous = running;
            running += delta;
            finite(running);
            data.push(pushBar(b, Math.min(previous, running), Math.abs(delta), delta, delta < 0 ? '#d64545' : '#2e8b57', rowIndexOf.get(key)));
          }
          if (limit?.includeOther) {
            const rest = restDeltaFor(c);
            if (rest !== undefined) {
              const previous = running;
              running += rest;
              finite(running);
              data.push(pushBar('Other', Math.min(previous, running), Math.abs(rest), rest, rest < 0 ? '#d64545' : '#2e8b57'));
            }
          }
          data.push(pushBar(c, Math.min(0, running), Math.abs(running), running, '#2673c9'));
        }
      }
    }
    option.xAxis = { type: 'category', data: axisNames.length ? axisNames : names };
    option.yAxis = { type: 'value' };
    option.grid = { left: 50, right: 24, top: 35, bottom: 55, containLabel: true };
    option.legend = { show: model.legend, bottom: 0, data: [fieldName(measure, model.formatting)] };
    option.series = [
      { type: 'bar', stack: 'waterfall', stackStrategy: 'all', data: assist, silent: true,
        itemStyle: { color: 'transparent', borderColor: 'transparent' }, emphasis: { disabled: true },
        tooltip: { show: false }, label: { show: false }, barMaxWidth: 72 },
      // 'all' is essential: ECharts' default same-sign stacking would move a
      // positive-height delta off its negative base when the total crosses zero.
      { type: 'bar', name: fieldName(measure, model.formatting), stack: 'waterfall', stackStrategy: 'all', data,
        itemStyle: { color: '#2673c9' }, barMaxWidth: 72, label: { show: model.labels, position: 'top', formatter: waterfallLabel },
        labelLayout: { hideOverlap: true }, ...(detailed ? {} : { tooltip: { formatter: waterfallTooltip } }) },
    ];
  } else if (model.kind === 'sankey') {
    const source = model.dimensions[0], destination = model.dimensions[1], weight = model.measures[0];
    if (!source) fail('SANKEY_SOURCE_REQUIRED: expected exactly one Source dimension');
    if (!destination) fail('SANKEY_DESTINATION_REQUIRED: expected exactly one Destination dimension');
    if (!weight) fail('SANKEY_WEIGHT_REQUIRED: expected exactly one Weight measure');
    // Typed identities share nodes across wells without conflating null with
    // the literal "(null)", or numbers with strings. Labels remain human-readable.
    const nodes = new Map<Cell, number>();
    const node = (value: Cell): number => {
      if (!nodes.has(value)) nodes.set(value, nodes.size);
      return nodes.get(value)!;
    };
    const pairs = new Map<number, Map<number, number>>();
    let total = 0;
    for (const row of rows) {
      const from = node(cell(row, source)), to = node(cell(row, destination)), value = number(row, weight);
      if (value === null || value < 0) fail('SANKEY_WEIGHT_INVALID: weights must be nonnegative, non-null numbers');
      if (!pairs.has(from)) pairs.set(from, new Map());
      const outgoing = pairs.get(from)!;
      outgoing.set(to, (outgoing.get(to) ?? 0) + value);
      total += value;
      if (!Number.isFinite(total)) fail('SANKEY_WEIGHT_OVERFLOW: total flow must be finite');
    }
    // Deliberate OpenSight behavior: sum duplicate supplied pairs; retain first
    // occurrence order (after an explicit field sort), then use ECharts' DAG
    // layout. No QuickSight node ordering or geometry parity is claimed.
    const nodeNames = [...nodes.keys()].map(label);
    const links = [...pairs].flatMap(([source, outgoing]) => [...outgoing].map(([target, value]) => ({ source, target, value, name: `${nodeNames[source]} → ${nodeNames[target]}` })));
    const indegrees = Array<number>(nodes.size).fill(0);
    for (const link of links) indegrees[link.target]!++;
    const queue = indegrees.flatMap((degree, i) => degree === 0 ? [i] : []);
    for (let i = 0; i < queue.length; i++) for (const target of pairs.get(queue[i]!)?.keys() ?? []) {
      if (--indegrees[target]! === 0) queue.push(target);
    }
    // Native Sankey cannot lay out cycles or all-zero flows. Reject them before
    // rendering instead of dropping edges, splitting shared nodes or inventing weights.
    if (queue.length !== nodes.size) fail('SANKEY_CYCLE_UNSUPPORTED: flows must be acyclic, including self-links');
    if (rows.length && total === 0) fail('SANKEY_ZERO_FLOW_UNSUPPORTED: at least one weight must be positive');
    option.legend = { show: model.legend, bottom: 0 };
    option.series = [{ type: 'sankey', name: fieldName(weight, model.formatting),
      left: 24, right: 100, top: 24, bottom: model.legend ? 48 : 24,
      nodeWidth: 16, nodeGap: 12, draggable: false,
      data: [...nodes].map(([value, index]) => ({ id: `node-${index}`, name: label(value), ...(Array.isArray(option.color) ? { itemStyle: { color: option.color[index % option.color.length] as string } } : {}) })), links,
      label: { show: model.labels, formatter: sankeyName, color: option.textStyle?.color }, labelLayout: { hideOverlap: true },
      ...(model.tooltipDetail?.type === 'detailed' ? {} : { tooltip: { formatter: sankeyTooltip } }),
      lineStyle: { color: 'source', opacity: 0.35 }, emphasis: { focus: 'adjacency' },
    }];
  } else if (model.kind === 'radar') {
    const category = model.dimensions[0], color = model.dimensions[1];
    if (!category) fail('RADAR_CATEGORY_REQUIRED: expected exactly one Category dimension');
    if (!model.measures.length) fail('RADAR_VALUES_REQUIRED: expected one or more Values measures');
    // Keep typed identities (null and the literal "(null)" are distinct axes/groups).
    const categories = [...new Set(rows.map(r => cell(r, category)))];
    const groups = new Map<Cell, Map<Cell, Row>>();
    for (const row of rows) {
      const group = color ? cell(row, color) : null;
      if (!groups.has(group)) groups.set(group, new Map());
      groups.get(group)!.set(cell(row, category), row);
    }
    const polygons = [...groups].flatMap(([group, byCategory]) => model.measures.map(field => ({
      name: color ? `${label(group)} · ${fieldName(field, model.formatting)}` : fieldName(field, model.formatting),
      value: categories.map(category => { const row = byCategory.get(category); return row ? number(row, field) : null; }),
    })));
    // Deliberate OpenSight scaling: each indicator uses supplied values, not a
    // shared QuickSight axis range. Degenerate zero/empty extents use [0, 1].
    option.radar = { radius: '62%', center: ['50%', '46%'], indicator: categories.map((category, i) => {
      const values = polygons.map(p => p.value[i]).filter((v): v is number => v !== null && v !== undefined);
      const min = Math.min(0, ...values), max = Math.max(0, ...values);
      const bound = Math.max(Math.abs(min), max) || 1;
      return { name: label(category), min: min < 0 ? -bound : 0, max: min < 0 ? bound : max || 1 };
    }) };
    option.legend = { show: model.legend, bottom: 0 };
    option.series = polygons.map((polygon): RadarSeriesOption => ({
      type: 'radar', name: polygon.name, data: [polygon], symbol: 'circle', symbolSize: 6,
      label: { show: model.labels }, labelLayout: { hideOverlap: true }, areaStyle: { opacity: 0.12 },
    }));
    // Native ECharts radar places nulls at the center. radar-gaps.ts removes
    // those vertices/edges and suppresses the fill of incomplete polygons.
  } else if (model.kind === 'scatter') {
    axes(); option.xAxis = { type: 'value', name: fieldName(model.measures[0]!, model.formatting) }; option.yAxis = { type: 'value', name: fieldName(model.measures[1]!, model.formatting) };
    option.series = [{ type: 'scatter', data: rows.map((r, i) => ({ name: names[i], value: model.measures.map(f => number(r, f)), symbolSize: model.measures[2] ? Math.min(60, 8 + Math.sqrt(nonnegative(r, 2))) : 12 })), label: { show: model.labels, formatter: '{b}' } }];
  } else if (model.kind === 'funnel') {
    option.series = [{ type: 'funnel', sort: 'none', left: '15%', width: '70%', top: 20, bottom: 20, label: { show: model.labels }, data: rows.map((r, i) => ({ name: names[i]!, value: nonnegative(r) })) }];
  } else if (model.kind === 'gauge') {
    if (rows.length > 1) fail('Gauge expects one aggregate row and a single measure');
    option.series = [{ type: 'gauge', min: model.gaugeMin, max: model.gaugeMax, progress: { show: true }, detail: { formatter: '{value}', fontSize: 22 }, data: rows.length && values()[0] !== null ? [{ name: fieldName(model.measures[0]!, model.formatting), value: values()[0]! }] : [] }];
    if (rows.length && values()[0] === null) model.warnings.push('Gauge measure is null; no needle value is shown.');
  } else if (model.kind === 'treemap') {
    type Node = { name: string; value?: number; children?: Node[]; sourceRowIndex?: number };
    const root: Node[] = [];
    rows.forEach((r, sourceRowIndex) => {
      let level = root;
      model.dimensions.forEach((f, i) => {
        const name = label(cell(r, f));
        let node = level.find(n => n.name === name);
        if (!node) { node = { name }; level.push(node); }
        if (i === model.dimensions.length - 1) {
          node.value = nonnegative(r);
          // Only leaves have a source row; overwritten paths keep the winning row.
          if (model.tooltipDetail?.type === 'detailed') node.sourceRowIndex = sourceRowIndex;
        }
        else { node.children ??= []; level = node.children; }
      });
    });
    option.series = [{ type: 'treemap', roam: false, nodeClick: false, breadcrumb: { show: false }, label: { show: model.labels }, data: root } satisfies TreemapSeriesOption];
  } else if (model.kind === 'heatmap') {
    const xs = [...new Set(names)], ys = [...new Set(rows.map(r => label(cell(r, model.dimensions[1]!))))];
    axes(); option.xAxis = { type: 'category', data: xs }; option.yAxis = { type: 'category', data: ys };
    option.visualMap = scale(values().filter((n): n is number => n !== null));
    option.series = [{ type: 'heatmap', label: { show: model.labels }, data: rows.map((r, i) => [xs.indexOf(names[i]!), ys.indexOf(label(cell(r, model.dimensions[1]!))), number(r, model.measures[0]!)]) }];
  } else if (model.kind === 'box') {
    const groups = [...new Set(names)];
    const data = groups.map(name => values().filter((n, i): n is number => n !== null && names[i] === name).sort((a, b) => a - b)).map(v => v.length ? [v[0]!, quartile(v, .25), quartile(v, .5), quartile(v, .75), v[v.length - 1]!] : Array<never | '-'>(5).fill('-'));
    axes(); option.xAxis = { type: 'category', data: groups }; option.series = [{ type: 'boxplot', data }];
  } else if (model.kind === 'histogram') {
    const samples = values().filter((n): n is number => n !== null), min = Math.min(...samples), max = Math.max(...samples);
    const count = min === max ? 1 : model.bins, width = min === max ? 1 : (max - min) / count;
    if (samples.length && !Number.isFinite(width)) fail('histogram range must be finite');
    const bins = samples.length ? Array<number>(count).fill(0) : [];
    samples.forEach(n => { const index = Math.min(count - 1, Math.floor((n - min) / width)); bins[index] = bins[index]! + 1; });
    axes(); option.xAxis = { type: 'category', name: fieldName(model.measures[0]!, model.formatting), data: bins.map((_, i) => `${+(min + i * width).toPrecision(6)}–${+(min + (i + 1) * width).toPrecision(6)}`) };
    option.yAxis = { type: 'value', name: 'Frequency', minInterval: 1 }; option.series = [{ type: 'bar', barCategoryGap: '0%', data: bins, label: { show: model.labels } }];
  } else if (model.kind === 'wordCloud') {
    const words = rows.map((r, i) => ({ name: names[i]!, value: nonnegative(r), i })).sort((a, b) => b.value - a.value || a.i - b.i).slice(0, 80);
    const max = Math.max(1, ...words.map(w => w.value));
    // A fixed virtual grid makes the layout deterministic in SSR and responsive in browsers.
    option.xAxis = { show: false, min: 0, max: 100 }; option.yAxis = { show: false, min: 0, max: 100 }; option.grid = { left: 5, right: 5, top: 5, bottom: 5 };
    const columns = Math.min(4, Math.ceil(Math.sqrt(words.length || 1))), lines = Math.ceil(words.length / columns);
    option.series = [{ type: 'scatter', symbolSize: 0, data: words.map((w, i) => ({ name: w.name, value: [(i % columns + .5) * 100 / columns, 100 - (Math.floor(i / columns) + .5) * 100 / lines, w.value],
      ...(model.tooltipDetail?.type === 'detailed' ? { sourceRowIndex: w.i } : {}),
      label: { show: true, position: 'inside', formatter: w.name.length > 22 ? w.name.slice(0, 21) + '…' : w.name, fontSize: Math.min(30, 11 + 19 * Math.sqrt(w.value / max), 160 / Math.max(1, w.name.length)), color: Array.isArray(option.color) ? option.color[i % option.color.length] as string : '#157f88' } })) }];
    if (rows.length > 80) model.warnings.push(`Word cloud displays 80 of ${rows.length} words; View data retains all supplied rows.`);
  } else if (model.kind === 'filledMap') {
    const unknown = names.filter(n => !countryNames.has(n));
    if (unknown.length) fail(`Map needs matching country fields. Unknown countries: ${unknown.slice(0, 8).join(', ')}. No geocoding is available.`);
    option.visualMap = scale(values().filter((n): n is number => n !== null));
    option.series = [{ type: 'map', map: WORLD_MAP, roam: true, label: { show: model.labels }, data: rows.map((r, i) => ({ name: names[i]!, ...(number(r, model.measures[0]!) === null ? {} : { value: number(r, model.measures[0]!)! }) })) }];
  } else if (model.kind === 'pointMap') {
    option.geo = { map: WORLD_MAP, roam: true, itemStyle: { areaColor: '#e3ebef', borderColor: '#81939d' } };
    option.series = [{ type: 'scatter', coordinateSystem: 'geo', data: rows.map(r => {
      const lat = cell(r, model.dimensions[0]!), lon = cell(r, model.dimensions[1]!);
      if (typeof lat !== 'number' || typeof lon !== 'number' || Math.abs(lat) > 90 || Math.abs(lon) > 180) fail('Point map needs numeric latitude [-90,90] and longitude [-180,180] geo fields');
      const value = nonnegative(r); return { value: [lon, lat, value], symbolSize: Math.min(50, 6 + Math.sqrt(value)) };
    }) }];
  }
}
