import { world } from './geo/world.js';
import { facetPanelStyle, facetTitleStyle, type FacetLayout } from './facet-layout.js';
import type { NativeChart, TreeNode } from './native-chart.js';

/** SVG geometry in CSS pixels. No DOM measurements or renderer state here. */
export function valueScale(values: number[], start: number, end: number, intervals: number) {
  let low = 0, high = 0;
  for (const value of values) {
    low = Math.min(low, value);
    high = Math.max(high, value);
  }
  if (high === low) high = 1;

  const rough = (high - low) / Math.max(1, intervals);
  const unit = 10 ** Math.floor(Math.log10(rough));
  const step = unit * ([1, 2, 2.5, 5, 10].find(m => m * unit >= rough) ?? 10);
  // Index from zero rather than repeatedly adding a fractional step.
  const first = Math.floor(low / step), last = Math.ceil(high / step);
  const ticks = Array.from({ length: last - first + 1 }, (_, i) => Number(((first + i) * step).toPrecision(12)));
  const at = (value: number) => start + (end - start) * (value / step - first) / (last - first);
  return { ticks, at };
}

/** Bars use whole bands. Line endpoints sit on the plot edges, with half
 * hit bands at either end. A single observation always stays centered. */
export function categoryScale(count: number, start: number, end: number, bars: boolean) {
  const step = (end - start) / Math.max(1, bars ? count : count - 1);
  return Array.from({ length: count }, (_, i) => {
    const center = start + step * (i + (bars || count === 1 ? 0.5 : 0));
    return { center, from: Math.max(start, center - step / 2), to: Math.min(end, center + step / 2) };
  });
}

export function barIntervals(series: (number | null)[][], stacked: boolean) {
  const positive: number[] = [], negative: number[] = [];
  return series.map(values => values.map((value, i) => {
    if (value === null) return null;
    const side = value < 0 ? negative : positive;
    const base = stacked ? side[i] ?? 0 : 0;
    const tip = base + value;
    side[i] = tip;
    return { base, tip };
  }));
}

/** Keep null gaps in both the line stroke and the area closure. */
export function runs<T>(points: (T | null)[]): T[][] {
  const result: T[][] = [];
  let current: T[] = [];
  for (const point of points) {
    if (point === null) current = [];
    else {
      if (!current.length) result.push(current);
      current.push(point);
    }
  }
  return result;
}

/** Estimate glyph width once, without rendering a hidden SVG to measure it. */
export function textWidth(text: string, size: number) {
  return Math.ceil(Array.from(text).reduce((w, c) => w + (/[il.,' ]/.test(c) ? 0.35 : /[MW@]|[^\x00-\x7F]/.test(c) ? 1 : 0.65), 0) * size);
}

export function fitText(text: string, width: number, size: number) {
  if (textWidth(text, size) <= width) return text;
  const chars = Array.from(text);
  let length = 0, used = size;
  for (const c of chars) {
    used += textWidth(c, size);
    if (used > width) break;
    length++;
  }
  return width < size ? '' : chars.slice(0, length).join('') + '…';
}

/** facetLayout owns the grid, including any pinned empty rows or columns. */
export function facetCell(grid: Pick<FacetLayout, 'cols' | 'gridRows' | 'topPad' | 'bottomPad'>,
  index: number, width: number, height: number) {
  const w = width / grid.cols;
  const h = height * (100 - grid.topPad - grid.bottomPad) / 100 / grid.gridRows;
  return { x: (index % grid.cols) * w, y: height * grid.topPad / 100 + Math.floor(index / grid.cols) * h,
    width: w, height: h };
}

/** Cells use visual coordinates. Everything inside a cell uses its local origin. */
export function facetPanels(chart: NativeChart, width: number, height: number) {
  const { grid, panels, model } = chart;
  if (!grid || !panels) return [];
  const opts = model.multiplesOptions;
  const { chrome, inset } = facetPanelStyle(opts);
  const style = facetTitleStyle(opts);
  const align = opts?.title.align ?? 'center';
  return panels.map((panel, i) => {
    const cell = facetCell(grid, i, width, height);
    // Cartesian gutters are percentages of the visual, not of each cell.
    const dx = Math.min(width * inset / 100, cell.width / 2);
    const dy = Math.min(height * inset / 100, cell.height / 2);
    const w = cell.width - 2 * dx, h = cell.height - 2 * dy;
    const stroke = Math.min(chrome?.borderWidth ?? 0, w, h);
    const frame = chrome && {
      x: dx + stroke / 2, y: dy + stroke / 2, width: w - stroke, height: h - stroke,
      fill: chrome.backgroundColor, stroke: chrome.borderColor, strokeWidth: stroke,
    };
    const pad = stroke + 4;
    const top = height * 0.015 + pad;
    const text = fitText(panel.title, w - 2 * pad, style.fontSize);
    const title = text && top + style.fontSize * 2 < cell.height - dy ? {
      ...style, children: text, y: top + style.fontSize / 2,
      x: align === 'left' ? dx + pad : align === 'right' ? cell.width - dx - pad : cell.width / 2,
      textAnchor: ({ left: 'start', right: 'end', center: 'middle' } as const)[align],
    } : undefined;
    const header = title ? top + style.fontSize + 2 : 0;
    const pie = model.kind === 'pie';
    const shrink = pie && opts?.gutter ? 0.92 : 1;
    const plotWidth = (pie ? cell.width : w) * shrink;
    const plotHeight = (pie ? cell.height - header : cell.height - dy - Math.max(dy, header)) * shrink;
    const plot = { x: (cell.width - plotWidth) / 2,
      y: pie ? header + (cell.height - header - plotHeight) / 2 : Math.max(dy, header),
      width: plotWidth, height: plotHeight };
    return { cell, frame, title, plot };
  });
}

/** Clamp centered labels to the viewport and suppress collisions. */
export function axisLabels(labels: string[], centers: number[], left: number, right: number, size: number, keepHorizon = false) {
  // Reserve the final forecast date before thinning the other dates.
  const last = labels.length - 1;
  const endWidth = keepHorizon && last >= 0 ? textWidth(fitText(labels[last]!, right - left, size), size) : 0;
  const limit = endWidth ? Math.min(right - endWidth, centers[last]! - endWidth / 2) - 8 : right;
  let edge = left;
  let stride = 1;
  return labels.flatMap((label, i) => {
    if (i !== last && i % stride) return [];
    const text = fitText(label, right - left, size);
    const half = textWidth(text, size) / 2;
    const x = Math.min(right - half, Math.max(left + half, centers[i]!));
    if (x - half < edge) {
      if (keepHorizon && i === stride) stride++;
      return [];
    }
    if (keepHorizon && i !== last && x + half > limit) return [];
    edge = x + half + 8;
    return [{ text, x, index: i }];
  });
}

/** Clockwise from noon. Two arcs per edge also handle a full circle (a
 * single SVG arc between identical endpoints draws nothing). */
export function pieSlices(values: number[], radius: number, hole: number) {
  const total = values.reduce((sum, n) => sum + n, 0);
  let sum = 0;
  const point = (angle: number, r: number) => `${Math.sin(angle) * r},${-Math.cos(angle) * r}`;
  const arc = (r: number, sweep: number, angle: number) => `A${r},${r} 0 0 ${sweep} ${point(angle, r)}`;
  const slices = values.flatMap((value, index) => {
    if (!value) return [];
    const from = sum / total * 2 * Math.PI;
    sum += value;
    const to = sum / total * 2 * Math.PI, mid = (from + to) / 2;
    const inner = hole * radius;
    const outerEdge = 'M' + point(from, radius) + arc(radius, 1, mid) + arc(radius, 1, to);
    const innerEdge = inner ? 'L' + point(to, inner) + arc(inner, 0, mid) + arc(inner, 0, from) : 'L0,0';
    return [{ index, path: outerEdge + innerEdge + 'Z', share: value / total }];
  });
  return { total, slices };
}

/** Both scatter and category plots label the value line inside the plot.
 * Switch sides at the edge so the line doesn't cut through its label. */
function referenceLayout(chart: NativeChart, at: (value: number) => number,
  left: number, right: number, top: number, bottom: number) {
  const { model, theme: { size } } = chart;
  const gap = 4;
  return chart.referenceLines.flatMap(({ value, color, label }) => {
    if (model.kind === 'bar100' && (value < 0 || value > 100)) return [];
    const pos = at(value);
    const line = model.horizontal ? { x1: pos, x2: pos, y1: top, y2: bottom }
      : { x1: left, x2: right, y1: pos, y2: pos };
    const text = bottom - top >= size + 2 * gap ? fitText(label, right - left - 2 * gap, size) : '';
    const width = textWidth(text, size);
    const after = model.horizontal && pos + width + 2 * gap <= right;
    const x = after ? pos + gap : model.horizontal ? Math.max(left + gap + width, pos - gap) : right - gap;
    const offset = size / 2 + gap;
    const y = model.horizontal ? top + offset
      : pos >= top + 2 * offset ? pos - offset : Math.min(bottom - offset, pos + offset);
    const textAnchor: 'start' | 'end' = after ? 'start' : 'end';
    return [{ color, line, label, text, x, y, textAnchor }];
  });
}

/** A null breaks both edges of the interval, just as it breaks a line. */
function forecastLayout(series: NativeChart['series'], bands: ReturnType<typeof categoryScale>, at: (value: number) => number) {
  return series.flatMap(({ forecast }) => {
    if (!forecast) return [];
    const { points, band, dividerIndex, color } = forecast;
    const segments = runs(points.map((p, i) => p && ({
      i, x: bands[i]!.center, y: at(p.value), join: p.forecastKind === 'join',
    })));
    const edges = band ? runs(band.lower.map((low, i) => low === null ? null : ({
      x: bands[i]!.center, lower: at(low), upper: at(band.upper[i]!),
    }))) : [];
    const polygons = edges.map(edge => [
      ...edge.map(p => `${p.x},${p.lower}`),
      ...edge.map(p => `${p.x},${p.upper}`).reverse(),
    ].join(' '));
    const divider = dividerIndex === undefined ? undefined : bands[dividerIndex]!.center;
    return [{ color, segments, polygons, divider }];
  });
}

/** Compute all band geometry in (category, value) space, then transpose it
 * once for horizontal bars. Leave room for the outermost tick labels. */
export function cartesianLayout(chart: NativeChart, width: number, height: number) {
  const { theme: { size }, categories, series, model, legend } = chart;
  const percent = model.kind === 'bar100';
  const stacked = model.stacked || percent;
  const histogram = model.kind === 'histogram';
  const barCount = model.kind === 'combo' ? Number(series[0]?.index === 0)
    : model.kind === 'bar' || percent || histogram || chart.waterfall ? series.length : 0;
  const bars = model.kind === 'box' || barCount > 0, horizontal = model.horizontal;
  const data = chart.waterfall ? [chart.waterfall] : barIntervals(series.map(s => s.values), stacked);
  const values = data.flatMap(group => group.flatMap(p => p ? [p.base, p.tip] : []));
  for (const line of chart.referenceLines) values.push(line.value);
  for (const { forecast } of series) {
    if (!forecast) continue;
    for (const p of forecast.points) if (p) values.push(p.value);
    if (forecast.band) {
      for (const edge of [forecast.band.lower, forecast.band.upper]) {
        for (const value of edge) if (value !== null) values.push(value);
      }
    }
  }
  // Small cells can be shorter than the normal axis margins. Give the marks
  // the available space instead of reversing an axis or losing the hit bands.
  const header = legend.length ? size + 20 : 0;
  const compact = width < size * 8 || height - header < size * 3 + 24;
  const pad = Math.min(5, width / 8, height / 8);
  const showLabels = !compact && model.labels && !stacked && model.kind !== 'box';
  const top = compact ? pad : header + (showLabels ? size + 10 : size);
  const bottom = compact ? height - pad : height - size - 14;
  const leftMargin = compact ? pad : horizontal ? Math.min(width * 0.33, categories.reduce((w, c) => Math.max(w, textWidth(c, size)), 0) + 14) : 0;
  const right = width - (compact ? pad : horizontal ? (showLabels ? Math.min(48, width / 3) : 24) : bars ? 6 : 22);
  const span = horizontal ? right - leftMargin : bottom - top;
  const scale = valueScale(percent ? [100] : values, horizontal ? leftMargin : bottom, horizontal ? right : top,
    percent ? (span < 180 ? 2 : 4) : Math.max(2, Math.floor(span / (horizontal ? 70 : 34))));
  const formatTick = new Intl.NumberFormat('en-US', { maximumFractionDigits: 12 }).format;
  const governed = horizontal ? chart.formatX : chart.formatY;
  const ticks = scale.ticks.filter(n => !histogram || Number.isInteger(n)).map((value, index) => {
    const label = governed ? governed(value, index) : formatTick(value) + (percent ? '%' : '');
    const text = governed && !horizontal ? fitText(label, width / 2 - 14, size) : label;
    return { text, pos: scale.at(value), labelPos: scale.at(value), value };
  });
  const tickWidth = Math.max(...ticks.map(t => textWidth(t.text, size)));
  const hideTicks = compact || (!horizontal && tickWidth + 14 > width / 2);
  const left = horizontal ? leftMargin : hideTicks ? pad : tickWidth + 14;
  if (horizontal && governed && !compact) {
    const visible = axisLabels(ticks.map(t => t.text), ticks.map(t => t.pos), 2, width - 2, size);
    for (const tick of ticks) tick.text = '';
    for (const { index, text, x } of visible) {
      ticks[index]!.text = text;
      ticks[index]!.labelPos = x;
    }
  } else {
    let edge = 0;
    for (const tick of ticks) {
      const half = horizontal ? textWidth(tick.text, size) / 2 : size / 2;
      const center = horizontal ? tick.pos : height - tick.pos;
      if (hideTicks || center - half < edge || center + half > (horizontal ? width : height)) tick.text = '';
      else edge = center + half + 4;
    }
  }
  const bands = categoryScale(categories.length, horizontal ? top : left, horizontal ? bottom : right, bars);
  const forecasts = forecastLayout(series, bands, scale.at);
  const labels = compact ? [] : horizontal
    ? categories.flatMap((label, i) => i % Math.max(1, Math.ceil((size + 5) * categories.length / (bottom - top))) ? []
      : [{ index: i, x: left - 10, text: fitText(label, left - 12, size) }])
    : axisLabels(categories, bands.map(b => b.center), Math.max(2, left - 8), width - 2, size, forecasts.length > 0);

  const groups = stacked ? 1 : Math.max(1, barCount);
  const band = (horizontal ? bottom - top : right - left) / Math.max(1, categories.length);
  const slot = histogram ? band : Math.min(62, band * (1 - (model.formatting?.barCategoryGap ?? 35) / 100) / groups);
  const thickness = Math.max(0, slot - (groups > 1 ? Math.min(3, slot * 0.1) : 0));
  function bar(i: number, j: number, base: number, tip: number) {
    const center = bands[i]!.center + ((stacked ? 0 : j) + 0.5 - groups / 2) * slot;
    const start = Math.min(scale.at(base), scale.at(tip));
    const length = Math.abs(scale.at(tip) - scale.at(base));
    return horizontal
      ? { x: start, y: center - thickness / 2, width: length, height: thickness }
      : { x: center - thickness / 2, y: start, width: thickness, height: length };
  }
  const references = referenceLayout(chart, scale.at, left, right, top, bottom);
  function barLabel(box: ReturnType<typeof bar>, label: string) {
    const w = textWidth(label, size);
    let x = horizontal ? box.x + box.width + 6 : box.x + box.width / 2;
    let y = horizontal ? box.y + box.height / 2 : box.y - size;
    for (const { line } of references) {
      if (horizontal) {
        if (x - 2 <= line.x1 && line.x1 <= x + w + 2) x = line.x1 + 4;
      } else if (Math.abs(line.y1 - y) < size / 2 + 2) y = line.y1 - size / 2 - 4;
    }
    // A currency label can be wider than the outside gutter. Keep the
    // value scale fixed and try the end of the bar, clear of reference lines.
    if (horizontal && chart.formatX && x + w > width && box.height >= size + 4) {
      let end = box.x + box.width - 6;
      for (const pos of references.map(r => r.line.x1).sort((a, b) => b - a)) {
        if (pos >= end - w - 2 && pos <= end + 2) end = pos - 4;
      }
      if (end - w >= box.x + 6) return { x: end, y, inside: true };
    }
    if (horizontal ? box.height < size || x + w > width : w > box.width) return;
    return { x, y, inside: false };
  }
  return { left, right, bottom, top, bands, ticks, labels, data, bar, barLabel, barCount, at: scale.at, showLabels, references, forecasts };
}

export function legendLayout(names: string[], width: number, size: number) {
  const limit = width / names.length;
  let next = 0;
  return names.map(name => {
    const text = fitText(name, limit - 30, size);
    const x = next;
    next += textWidth(text, size) + 30;
    return { text, x };
  });
}

/** Place the keyed labels beside a wide pie, beneath a narrow one. */
export function pieLayout(chart: NativeChart, width: number, height: number) {
  const { model, legend, categories, theme: { size } } = chart;
  const side = width >= 420;
  const listWidth = side ? Math.min(275, width * 0.51) : width;
  const labelWidth = listWidth - (model.labels ? 6 * size + 20 : 20);
  const lineHeight = Math.max(0, Math.min(38, (height - (side ? 24 : 124)) / Math.max(1, categories.length)));
  const rows = (legend.length || model.labels) && labelWidth >= size && lineHeight >= size + 4 ? categories.length : 0;
  // Even on a short card there must be a way to restore hidden slices.
  const header = !rows && legend.length ? size * 2 + 8 : 0;
  const plotWidth = side && rows ? width - listWidth - 20 : width;
  const plotHeight = Math.max(0, height - header - (side ? 0 : rows * lineHeight));
  const radius = Math.min(plotWidth, plotHeight) * 0.43;
  const x = plotWidth / 2;
  const y = header + plotHeight / 2;
  const top = side ? (height - rows * lineHeight) / 2 : plotHeight;
  const labels = categories.slice(0, rows).map((name, i) => ({
    x: width - listWidth, y: top + (i + 0.5) * lineHeight,
    text: fitText(name, labelWidth, size),
  }));
  return { x, y, radius, labels, lineHeight, header };
}

/** Width at each boundary is the next stage's amount, in result order. */
export function funnelLayout(values: number[], width: number, height: number) {
  const max = Math.max(0, ...values);
  const total = values.reduce((sum, value) => sum + value, 0);
  const step = height / Math.max(1, values.length);
  const half = (i: number) => max ? (values[i] ?? 0) / max * width / 2 : 0;
  return values.map((value, i) => {
    const x = width / 2, y = i * step, a = half(i), b = half(i + 1);
    return { path: `M${x - a},${y}H${x + a}L${x + b},${y + step}H${x - b}Z`,
      share: total ? value / total : 0, center: y + step / 2, step };
  });
}

/** Left to right across a semicircle. Only the ink is clamped to the range. */
export function gaugeLayout(value: number | null, min: number, max: number, width: number, height: number, size: number) {
  const radius = Math.min(width * 0.36, (height - size * 2.5) * 0.88);
  const x = width / 2, y = (height + radius * 1.08 - size * 2.5) / 2;
  const fraction = value === null ? 0 : Math.max(0, Math.min(1, (value - min) / (max - min)));
  const arc = (angle: number) => `M${-radius},0A${radius},${radius} 0 0 1 ${-radius * Math.cos(angle)},${-radius * Math.sin(angle)}`;
  return { x, y, radius, track: arc(Math.PI), fill: fraction ? arc(fraction * Math.PI) : null, fraction };
}

export function scatterLayout(chart: NativeChart, width: number, height: number) {
  const { series, theme: { size } } = chart;
  const xs = series[0]!.values, ys = series[1]!.values, sizes = series[2]?.values;
  const observations = xs.flatMap((x, i) => {
    const y = ys[i];
    if (x === null || y == null) return [];
    const r = sizes ? Math.min(30, 4 + Math.sqrt(sizes[i]!) / 2) : 6;
    return [{ x, y, i, r }];
  });
  const pad = observations.reduce((n, p) => Math.max(n, p.r), 8) + 2;
  const top = size + pad, bottom = height - 2 * size - 10 - pad;
  const values = observations.map(p => p.y).concat(chart.referenceLines.map(line => line.value));
  const y = valueScale(values, bottom, top, Math.floor((bottom - top) / 40));
  // Keep both value scales fixed. A long y label must not move the x ticks
  // or change their interval count. Use the available gutter before fitting.
  const left = Math.min(width / 3, Math.max(...y.ticks.map(t => textWidth(String(t), size))) + pad + 6);
  const right = width - pad;
  const x = valueScale(observations.map(p => p.x), left, right, Math.floor((right - left) / 68));
  const yLabelX = left - (chart.formatY ? Math.max(4, pad - 6) : pad);
  const yLabels = chart.formatY ? y.ticks.map((t, i) => fitText(chart.formatY!(t, i), yLabelX, size)) : y.ticks.map(String);
  const labels = axisLabels(x.ticks.map(chart.formatX ?? String), x.ticks.map(x.at), left - pad, width, size);
  const points = observations.map(p => ({ ...p, cx: x.at(p.x), cy: y.at(p.y) }));
  const references = referenceLayout(chart, y.at, left, right, top, bottom);
  return { x, y, points, left, right, top, bottom, pad, labels, yLabels, yLabelX, references };
}

/** Match the compiler's zero-inclusive visual map. A faint tint distinguishes
 * the minimum from an empty cell or country. */
export function colorScale(values: (number | null)[]) {
  let min = 0, max = 1;
  for (const n of values) if (n !== null) {
    min = Math.min(min, n);
    max = Math.max(max, n);
  }
  return { min, max, opacity: (n: number) => 0.14 + 0.86 * (n - min) / (max - min) };
}

export function heatmapLayout(chart: NativeChart, width: number, height: number) {
  // The compiler puts the first well on X, the second on Y, ascending from the bottom.
  const pairs = chart.heatmap!, { size } = chart.theme;
  const xs = [...new Set(pairs.map(p => p[0]))], ys = [...new Set(pairs.map(p => p[1]))];
  const left = Math.min(width * 0.32, Math.max(0, ...ys.map(s => textWidth(s, size))) + 10);
  const bottom = height - size - 10, top = chart.model.legend ? size + 12 : 0;
  const w = (width - left) / xs.length, h = (bottom - top) / ys.length;
  const x = new Map(xs.map((name, i) => [name, left + i * w]));
  const y = new Map(ys.map((name, i) => [name, bottom - (i + 1) * h]));
  const columns = axisLabels(xs, xs.map(s => x.get(s)! + w / 2), left, width, size);
  const rows = ys.flatMap((name, i) => i % Math.ceil((size + 4) / h) ? []
    : [{ text: fitText(name, left - 8, size), y: y.get(name)! + h / 2 }]);
  const cells = pairs.flatMap(([a, b], i) => {
    const value = chart.series[0]!.values[i];
    return value == null ? [] : [{ i, value, x: x.get(a)!, y: y.get(b)!, width: w, height: h }];
  });
  return { left, rows, columns, cells };
}

/** Slice and dice. Siblings partition their parent, alternating axes by depth. */
export function treemapLayout(nodes: TreeNode[], width: number, height: number) {
  const leaves: { index: number; group: number; x: number; y: number; width: number; height: number }[] = [];
  function slice(items: TreeNode[], x: number, y: number, w: number, h: number, vertical: boolean, group?: number) {
    const total = items.reduce((sum, node) => sum + node.value, 0);
    let cursor = 0;
    items.forEach((node, i) => {
      if (!node.value) return;
      const length = node.value / total * (vertical ? w : h);
      const left = vertical ? x + cursor : x, top = vertical ? y : y + cursor;
      const cw = vertical ? length : w, ch = vertical ? h : length;
      if (node.children) slice(node.children, left, top, cw, ch, !vertical, group ?? i);
      else leaves.push({ index: node.index!, group: group ?? i, x: left, y: top, width: cw, height: ch });
      cursor += length;
    });
  }
  slice(nodes, 0, 0, width, height, width >= height);
  return leaves;
}

export function boxLayout(chart: NativeChart, layout: ReturnType<typeof cartesianLayout>) {
  return layout.bands.flatMap(({ center, from, to }, i) => {
    const stats = chart.series.map(s => s.values[i]);
    if (stats.some(n => n == null)) return [];
    const y = (j: number) => layout.at(stats[j]!);
    const half = Math.min(32, (to - from) * 0.3);
    const cap = (v: number) => `M${center - half / 2},${v}h${half}`;
    const whiskers = `${cap(y(0))}M${center},${y(0)}V${y(1)}M${center},${y(3)}V${y(4)}${cap(y(4))}`;
    return [{ i, whiskers, x: center - half, y: y(3), width: half * 2, height: y(1) - y(3), median: y(2) }];
  });
}

export function radarLayout(chart: NativeChart, width: number, height: number) {
  const { radar, theme: { size } } = chart;
  const top = chart.legend.length ? size + 16 : 0;
  const radius = Math.max(1, Math.min(width * 0.32, (height - top) / 2 - size * 1.6));
  const cx = width / 2, cy = (height + top) / 2;
  const axes = radar!.map(({ name, min, max }, i) => {
    const angle = 2 * Math.PI * i / radar!.length;
    const point = (r: number) => ({ x: cx + Math.sin(angle) * r, y: cy - Math.cos(angle) * r });
    const label = point(radius + size);
    const anchor = Math.abs(Math.sin(angle)) < 0.2 ? 'middle' as const
      : label.x > cx ? 'start' as const : 'end' as const;
    const limit = (anchor === 'middle' ? 2 : 1) * Math.min(label.x, width - label.x);
    return { ...point(radius), label, anchor, name: fitText(name, limit, size),
      at: (n: number) => point(radius * ((n - min) / (max - min))) };
  });
  const polygons = chart.series.map(s => {
    const points = s.values.map((n, i) => n === null ? null : axes[i]!.at(n));
    const complete = !points.includes(null);
    // Keep the wraparound edge when both endpoints exist, even across a gap elsewhere.
    const segments = runs(complete ? points : [...points, points[0] ?? null]);
    const path = segments.map(run => 'M' + run.map(p => `${p.x},${p.y}`).join('L')).join('');
    return { points, path: complete ? path + 'Z' : path, complete };
  });
  return { axes, polygons, cx, cy };
}

/** Longest-path depth on the compiler's DAG. A single pixel scale across
 * columns keeps both ends of each ribbon and all node heights comparable. */
export function sankeyLayout(graph: NonNullable<NativeChart['sankey']>, width: number, height: number) {
  const nodes = graph.nodes.map((name, i) => ({
    name, i, depth: 0, degree: 0, next: [] as number[],
    input: 0, output: 0, x: 0, y: 0, height: 0, inY: 0, outY: 0,
  }));
  for (const { source, target, value } of graph.links) {
    const a = nodes[source]!, b = nodes[target]!;
    a.next.push(target);
    a.output += value;
    b.input += value;
    b.degree++;
  }
  const queue = nodes.filter(n => !n.degree);
  for (const node of queue) for (const i of node.next) {
    const child = nodes[i]!;
    child.depth = Math.max(child.depth, node.depth + 1);
    if (!--child.degree) queue.push(child);
  }
  const columns: (typeof nodes)[] = [];
  for (const node of nodes) (columns[node.depth] ??= []).push(node);
  const bar = Math.min(14, width / (columns.length * 3));
  const step = (width - bar) / Math.max(1, columns.length - 1);
  const gap = Math.min(14, height / (2 * Math.max(1, ...columns.map(c => c.length))));
  const flow = (node: typeof nodes[number]) => Math.max(node.input, node.output);
  const totals = columns.map(column => column.reduce((sum, node) => sum + flow(node), 0));
  const scale = Math.min(...columns.map((col, i) => totals[i] ? (height - gap * (col.length - 1)) / totals[i]! : Infinity));
  columns.forEach((column, i) => {
    let y = (height - totals[i]! * scale - gap * (column.length - 1)) / 2;
    for (const node of column) {
      node.x = i * step;
      node.y = node.inY = node.outY = y;
      node.height = flow(node) * scale;
      y += node.height + gap;
    }
  });
  const links = graph.links.map(({ source, target, value }) => {
    const a = nodes[source]!, b = nodes[target]!;
    const x = a.x + bar, u = b.x, mid = (x + u) / 2, y = a.outY, v = b.inY;
    const h = value * scale;
    a.outY += h;
    b.inY += h;
    const path = `M${x},${y}C${mid},${y} ${mid},${v} ${u},${v}v${h}C${mid},${v+h} ${mid},${y+h} ${x},${y+h}Z`;
    return { path, source, target, height: h };
  });
  return { nodes, links, bar, step };
}

/** Keep paths in geographic coordinates. The enclosing SVG transform projects
 * every vertex at once, including islands and interior rings (even-odd fill). */
export function worldPaths() {
  return world.features.map(({ properties, geometry }) => {
    const rings = geometry.type === 'Polygon' ? geometry.coordinates as number[][][]
      : (geometry.coordinates as number[][][][]).flat();
    return { name: properties.name, path: rings.map(r => 'M' + r.join('L') + 'Z').join('') };
  });
}

export function worldProjection(width: number, height: number, top: number, pad = 1) {
  const scale = Math.min((width - 2 * pad) / 360, (height - top - 2 * pad) / 180);
  const x = width / 2, y = (height + top) / 2;
  return { x, y, scale };
}

export function mapLayout(chart: NativeChart, width: number, height: number) {
  const { coordinates, series, model, theme } = chart;
  const radii = coordinates?.map((_, i) => Math.min(25, 3 + Math.sqrt(series[0]!.values[i]!) / 2)) ?? [];
  const top = !coordinates && model.legend ? theme.size + 10 : 0;
  const projection = worldProjection(width, height, top, radii.reduce((pad, r) => Math.max(pad, r + 1), 1));
  const { x, y, scale } = projection;
  const points = coordinates?.map(({ lat, lon }, i) => ({
    cx: x + lon * scale, cy: y - lat * scale, r: radii[i]!,
  }));
  return { ...projection, points };
}
