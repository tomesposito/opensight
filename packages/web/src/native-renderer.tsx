import { Component, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { displayCell, richTextEscape } from './tooltip-content.js';
import type { CompiledVisual } from './compiler.js';
import type { ChartInteractionProps } from './renderer.js';
import { NativeBrush, type BrushEnd } from './native-brush.js';
import { brushSelection, rowSelection, supportsPointSelection } from './visual-selection.js';
import { NativeAxisError, nativeChart, visibleChart, percent, type NativeChart } from './native-chart.js';
import { chartSummary, pointDescription, seriesCue } from './native-a11y.js';
import { boxLayout, cartesianLayout, colorScale, facetPanels, fitText, heatmapLayout, funnelLayout, gaugeLayout, legendLayout, mapLayout, pieLayout, pieSlices, radarLayout, runs, sankeyLayout, scatterLayout, textWidth, treemapLayout, worldPaths } from './native-layout.js';

interface LegendControls {
  hidden: ReadonlySet<string>;
  toggle: (name: string) => void;
}

// Keyboard navigation inspects whole categories. Hover can identify a
// particular mark, or an overlay (null) with no selectable result.
type Mark = { axis: number; series: number } | null;

interface PlotProps extends LegendControls {
  chart: NativeChart;
  width: number;
  height: number;
  active: number | null;
  highlight: (index: number | null, mark?: Mark) => void;
  select?: (index: number, series: number) => void;
  requireSeries: boolean;
  onBrush?: BrushEnd;
}

function svgButton(name: string, onClick: () => void) {
  return {
    role: 'button', tabIndex: 0, cursor: 'pointer', 'aria-label': name, onClick,
    onKeyDown: (event: React.KeyboardEvent<SVGGElement>) => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      onClick();
    },
  };
}

function legendButton({ hidden, toggle }: LegendControls, name: string, label: string) {
  const visible = !hidden.has(name);
  // Speech input can use the text on screen even when it ends mid-word.
  const accessibleName = label && label !== '…' && label !== name ? `${label} (${name})` : name;
  return { ...svgButton(accessibleName, () => toggle(name)), 'aria-pressed': visible, opacity: visible ? 1 : 0.4 };
}

const markerPoints = {
  triangle: '0,-1 1,1 -1,1',
  diamond: '0,-1 1,0 0,1 -1,0',
  cross: '-.4,-1 .4,-1 .4,-.4 1,-.4 1,.4 .4,.4 .4,1 -.4,1 -.4,.4 -1,.4 -1,-.4 -.4,-.4',
};

function Marker({ shape, x, y, r, fill, stroke }: {
  shape: ReturnType<typeof seriesCue>['marker']; x: number; y: number; r: number; fill: string; stroke?: string;
}) {
  if (shape === 'circle') return <circle cx={x} cy={y} r={r} fill={fill} stroke={stroke} strokeWidth="1.5" />;
  if (shape === 'square') return <rect x={x - r} y={y - r} width={2 * r} height={2 * r} fill={fill} stroke={stroke} strokeWidth="1.5" />;
  return <polygon points={markerPoints[shape]} transform={`translate(${x} ${y}) scale(${r})`}
    fill={fill} stroke={stroke} strokeWidth="1.5" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />;
}

function lineCue(kind: NativeChart['model']['kind'], index: number) {
  return kind === 'line' || kind === 'area' ? seriesCue(index) : undefined;
}

function Legend(props: Pick<PlotProps, 'chart' | 'width'> & LegendControls) {
  const { chart: { legend, theme: { size } }, width } = props;
  const [page, setPage] = useState(0);
  if (!legend.length) return null;
  // Keep room for a swatch and a readable label on each page. A clipped
  // entry would otherwise leave its series permanently hidden on resize.
  const minimum = 30 + 3 * size;
  const paged = legend.length * minimum > width;
  const gutter = paged ? 24 : 0;
  const available = width - 2 * gutter;
  const count = paged ? Math.max(1, Math.floor(available / minimum)) : legend.length;
  const pages = Math.ceil(legend.length / count);
  const first = Math.min(page, pages - 1) * count;
  const items = legend.slice(first, first + count);
  function arrow(step: -1 | 1) {
    const name = step === 1 ? 'Next legend entries' : 'Previous legend entries';
    const go = () => setPage((first / count + step + pages) % pages);
    return <g transform={`translate(${step === 1 ? width - gutter : 0} ${size})`} {...svgButton(name, go)}>
      <rect width={gutter} y={-size} height={size * 2} fill="transparent" />
      <path d={step === 1 ? 'M9 -5l5 5-5 5' : 'M15 -5l-5 5 5 5'} stroke={props.chart.theme.text} strokeWidth="2" fill="none" />
    </g>;
  }
  return <>
    {paged && arrow(-1)}
    {legendLayout(items.map(s => s.name), available, size).map((entry, i) => {
      const { name, color } = items[i]!;
      const cue = lineCue(props.chart.model.kind, first + i);
      return <g key={first + i} transform={`translate(${gutter + entry.x} ${size})`} {...legendButton(props, name, entry.text)}>
        <rect width={textWidth(entry.text, size) + 22} y={-size} height={size * 2} fill="transparent" />
        {cue ? <>
          <line x2="13" stroke={color} strokeWidth="2" strokeDasharray={cue.dash} />
          <Marker shape={cue.marker} x={4} y={0} r={3.5} fill={color} />
        </> : <circle cx="5" r="4" fill={color} />}
        <text x="15">{entry.text}</text>
      </g>;
    })}
    {paged && arrow(1)}
  </>;
}

function ReferenceLines({ references, surface }: { references: ReturnType<typeof cartesianLayout>['references']; surface: string }) {
  return <>{references.map(({ color, line, label, text, x, y, textAnchor }, i) =>
    <g key={i} pointerEvents="none" aria-label={label}>
      <line {...line} stroke={color} strokeDasharray="5 4" />
      {text && <text x={x} y={y} textAnchor={textAnchor} fill={color} stroke={surface} strokeWidth="3"
        paintOrder="stroke">{text}</text>}
    </g>)}</>;
}

function Cartesian(props: PlotProps) {
  const { chart, width, height, active, select, requireSeries } = props;
  const { theme: { text, surface, size }, model, series } = chart;
  const { horizontal, kind } = model;
  const layout = useMemo(() => cartesianLayout(chart, width, height), [chart, width, height]);
  const { left, right, bottom, top, bands, ticks, labels, data, bar, barCount, at, showLabels } = layout;
  // Bands sit behind the marks. A category alone is enough for an app
  // action, but an embed click must identify the actual compiled series.
  function bandTarget(i: number) {
    if (!select) return hover(props, i);
    const visible = series.filter(s => s.values[i] != null);
    if (!visible.length || (requireSeries && visible.length !== 1)) return hover(props, i, null);
    return { ...hover(props, i), ...pointTarget(props, i, visible[0]) };
  }
  const guide = active === null ? undefined : bands[active];
  return <>
    <Legend {...props} />
    {ticks.map(({ value, text: label, pos, labelPos }) => <g key={value}>
      <line {...(horizontal ? { x1: pos, x2: pos, y1: top, y2: bottom } : { x1: left, x2: right, y1: pos, y2: pos })}
        stroke={text} strokeOpacity={value === 0 ? 0.28 : 0.1} shapeRendering="crispEdges" />
      {label && <text x={horizontal ? labelPos : left - 10} y={horizontal ? bottom + size + 5 : pos}
        textAnchor={horizontal ? 'middle' : 'end'} opacity="0.72">{label}</text>}
    </g>)}
    {labels.map(label => <text key={label.index} x={label.x} y={horizontal ? bands[label.index]!.center : bottom + size + 5}
      textAnchor={horizontal ? 'end' : 'middle'} opacity="0.82">{label.text}</text>)}
    <NativeBrush layout={layout} horizontal={horizontal} onBrush={props.onBrush} highlight={props.highlight}>
      {series.length > 0 && (model.tooltip || select) && bands.map(({ from, to }, i) => <rect key={i} data-hit={i} fill="transparent" aria-hidden="true"
        {...(horizontal ? { x: left, y: from, width: right - left, height: to - from }
          : { x: from, y: top, width: to - from, height: bottom - top })}
        {...bandTarget(i)} />)}
      {layout.forecasts.map(({ polygons, color, divider }, j) => <g key={j} pointerEvents="none">
        {polygons.map((points, i) => <polygon key={i} points={points} fill={color} fillOpacity="0.16" />)}
        {divider !== undefined && <line x1={divider} x2={divider} y1={top} y2={bottom} stroke="#98a4ab" strokeWidth="1" />}
      </g>)}
      {guide && barCount < series.length && <line x1={guide.center} x2={guide.center} y1={top} y2={bottom}
        stroke={text} strokeOpacity="0.35" strokeDasharray="3 3" pointerEvents="none" />}
      {kind === 'box' ? boxLayout(chart, layout).map(({ i, whiskers, median, ...box }) =>
        <g key={i} {...point(props, i)} pointerEvents="none" stroke={series[0]!.color} strokeWidth="1.5" opacity={active === null || active === i ? 1 : 0.55}>
          <path d={whiskers} fill="none" />
          <rect {...box} fill={series[0]!.color} fillOpacity="0.2" />
          <line x1={box.x} x2={box.x + box.width} y1={median} y2={median} strokeWidth="3" />
        </g>) : series.map((s, j) => {
        if (j < barCount) return <g key={j}>
          {data[j]!.map((p, i) => {
            if (!p) return null;
            const box = bar(i, j, p.base, p.tip);
            const label = s.format(s.values[i]!);
            const position = showLabels && layout.barLabel(box, label);
            return <g key={i} {...point(props, i, s)}>
              <rect {...box} rx={model.stacked || kind === 'bar100' || kind === 'histogram' ? 0 : 2} fill={chart.waterfall?.[i]?.color ?? s.colors?.[i] ?? s.color} opacity={active === null || active === i ? 1 : 0.55} />
              {kind === 'bar100' && model.labels && box.width > textWidth(label, size) + 4 && box.height > size + 4 &&
                <text x={box.x + box.width / 2} y={box.y + box.height / 2} textAnchor="middle"
                  stroke={surface} strokeWidth="3" paintOrder="stroke">{label}</text>}
              {position && <text x={position.x} y={position.y} textAnchor={position.inside ? 'end' : horizontal ? 'start' : 'middle'}
                {...(position.inside && { stroke: surface, strokeWidth: 3, paintOrder: 'stroke' })}
                fontWeight="500">{label}</text>}
            </g>;
          })}
        </g>;

        // Filtering the legend must not change a remaining series' cue.
        const cue = lineCue(kind, s.index);
        const points = s.values.map((value, i) => {
          if (value === null) return null;
          const { center: x, from, to } = bands[i]!;
          const label = showLabels ? s.format(value) : '';
          const space = 2 * Math.min(x, width - x, (to - from) / 2);
          return { x, y: at(value), i, color: s.colors?.[i], label: textWidth(label, size) + 2 <= space ? label : '' };
        });
        return <g key={j}>
          {runs(points).map(segment => {
            const first = segment[0]!, last = segment.at(-1)!;
            const d = 'M' + segment.map(p => `${p.x},${p.y}`).join('L');
            return <g key={first.i}>
              {kind === 'area' && <path d={`${d}L${last.x},${at(0)}L${first.x},${at(0)}Z`} fill={s.color} fillOpacity="0.14" pointerEvents="none" />}
              <path d={d} fill="none" stroke={s.color} strokeWidth="2.25" strokeDasharray={cue?.dash}
                strokeLinejoin="round" strokeLinecap="round" pointerEvents="none" />
              {segment.map(p => <g key={p.i} {...point(props, p.i, s)}>
                {select && <circle cx={p.x} cy={p.y} r="7" fill="transparent" />}
                {(p.color || segment.length <= 16 || active === p.i) && <Marker shape={cue?.marker ?? 'circle'}
                  x={p.x} y={p.y} r={active === p.i ? 5 : 3.5} fill={p.color ?? s.color} stroke={surface} />}
                {p.label && <text x={p.x} y={p.y - size - 2} textAnchor="middle">{p.label}</text>}
              </g>)}
            </g>;
          })}
        </g>;
      })}
      {layout.forecasts.map(({ segments, color }, j) => <g key={j} pointerEvents="none">
        {segments.map(segment => <g key={segment[0]!.i}>
          <path d={'M' + segment.map(p => `${p.x},${p.y}`).join('L')} fill="none"
            stroke={color} strokeWidth="2" strokeDasharray="6 4" strokeLinejoin="round" />
          {/* A fitted marker can overlap an actual category. Keep its hover
              and brush target, but never let its click reach that row. */}
          {segment.map(p => !p.join && <circle key={p.i} cx={p.x} cy={p.y} r={active === p.i ? 5 : 3}
            fill={surface} stroke={color} strokeWidth="1.5" data-forecast={p.i}
            pointerEvents="visiblePainted" {...hover(props, p.i, null)} />)}
        </g>)}
      </g>)}
    </NativeBrush>
    <ReferenceLines references={layout.references} surface={surface} />
  </>;
}

function hover({ chart, highlight, onBrush }: PlotProps, index: number, mark?: Mark) {
  return chart.model.tooltip ? {
    onPointerEnter: (event: React.PointerEvent) => {
      if (!onBrush || !event?.buttons) highlight(index, mark);
    },
    onPointerLeave: () => highlight(null),
  } : {};
}

type Series = NativeChart['series'][number];

// Resolve transformed marks before offering a click or keyboard selection.
// Waterfall totals and Other bars have no source row, even at a valid axis index.
function pointTarget({ chart, select }: Pick<PlotProps, 'chart' | 'select'>, axis: number, series?: Series) {
  const index = series?.rowIndices ? series.rowIndices[axis] : axis;
  const rowIndex = chart.waterfall ? chart.waterfall[axis]?.sourceRowIndex : index;
  if (!select || typeof rowIndex !== 'number') return;
  if (chart.model.kind === 'gauge' && chart.series[0]!.values[0] == null) return;
  const j = series?.index ?? 0;
  return { cursor: 'pointer', 'data-series': j, 'data-point': index, onClick: () => select(rowIndex, j) };
}

function point(props: PlotProps, index: number, series?: Series, tooltipIndex = index) {
  const mark = series && { axis: index, series: series.index };
  return { role: 'img', 'aria-label': pointDescription(props.chart, index, series?.index),
    ...hover(props, tooltipIndex, mark), ...pointTarget(props, index, series) };
}

function hit(props: PlotProps, index: number) {
  return { 'data-hit': index, ...point(props, index) };
}

function ColorKey({ chart, width, scale }: { chart: NativeChart; width: number; scale: ReturnType<typeof colorScale> }) {
  if (!chart.model.legend) return null;
  const { size } = chart.theme, measure = chart.series[0]!;
  const step = Math.min(8, width / 50);
  return <g transform={`translate(${width / 2} ${size / 2 + 2})`}>
    {Array.from({ length: 16 }, (_, i) => <rect key={i} x={(i - 8) * step} y={-4} width={step + 0.2} height="8"
      fill={measure.color} fillOpacity={scale.opacity(scale.min + (scale.max - scale.min) * i / 15)} />)}
    <text x={-8 * step - 6} textAnchor="end">{measure.format(scale.min)}</text>
    <text x={8 * step + 6}>{measure.format(scale.max)}</text>
  </g>;
}

function WorldMap(props: PlotProps) {
  const { chart, width, height, active } = props;
  const { countries, series, theme: { text, surface } } = chart;
  const paths = useMemo(worldPaths, []);
  const measure = series[0]!, scale = colorScale(measure.values);
  const { x, y, scale: k, points } = mapLayout(chart, width, height);
  return <>
    {countries && <ColorKey {...{ chart, width, scale }} />}
    <g transform={`translate(${x} ${y}) scale(${k} ${-k})`} fillRule="evenodd">
      {paths.map(({ name, path }) => {
        const index = countries?.get(name);
        const value = index === undefined ? null : measure.values[index];
        return <path key={name} d={path} data-country={name}
          fill={value == null ? text : measure.color} fillOpacity={value == null ? 0.08 : scale.opacity(value)}
          stroke={active === index ? text : surface} strokeWidth={(active === index ? 1.3 : 0.55) / k}
          {...(index === undefined ? {} : hit(props, index))} />;
      })}
    </g>
    {points?.map((point, i) => <circle key={i} {...point} fill={measure.color} stroke={surface}
      fillOpacity={active === i ? 1 : 0.78} {...hit(props, i)} />)}
  </>;
}

function Sankey(props: PlotProps) {
  const { chart, width, height, active } = props;
  const { theme: { size, surface }, color, model } = chart;
  const top = chart.legend.length ? size + 16 : 0;
  const { nodes, links, bar, step } = useMemo(() =>
    sankeyLayout(chart.sankey!, width, height - top), [chart, width, height, top]);
  return <>
    <Legend {...props} />
    {chart.series.length > 0 && <g transform={`translate(0 ${top})`}>
      {links.map(({ path, source }, i) => <path key={i} d={path} fill={color(source)}
        fillOpacity={active === i ? 0.7 : 0.32} {...hit(props, i)} />)}
      {nodes.map(node => {
        const end = node.x + bar + step > width + 0.1;
        const value = Math.max(node.input, node.output);
        return <g key={node.i}>
          <rect x={node.x} y={node.y} width={bar} height={node.height} fill={color(node.i)}>
            {model.tooltip && <title>{chart.tooltips ? richTextEscape(`${node.name}: ${value}`) : `${node.name} · ${chart.series[0]!.format(value)}`}</title>}
          </rect>
          {node.height >= size && <text x={node.x + (end ? -5 : bar + 5)} y={node.y + node.height / 2}
            stroke={surface} strokeWidth="3" paintOrder="stroke" textAnchor={end ? 'end' : 'start'} pointerEvents="none">
            {fitText(node.name, (step - bar) / 2 - 8, size)}
          </text>}
        </g>;
      })}
    </g>}
  </>;
}

function Radar(props: PlotProps) {
  const { chart, width, height, active } = props;
  const { theme: { text, size }, series } = chart;
  // The detailed radar formatter describes a whole series polygon. Basic
  // tooltips still group the measures at a single indicator.
  const detailed = !!chart.tooltips;
  const { axes, polygons, cx, cy } = radarLayout(chart, width, height);
  return <>
    <Legend {...props} />
    {[0.25, 0.5, 0.75, 1].map(k => <polygon key={k} fill="none" stroke={text} strokeOpacity="0.13"
      points={axes.map(a => `${cx + (a.x - cx) * k},${cy + (a.y - cy) * k}`).join(' ')} />)}
    {axes.map((a, i) => <g key={i}>
      <line x1={cx} y1={cy} x2={a.x} y2={a.y} stroke={text} opacity={!detailed && active === i ? 0.6 : 0.18} />
      <text {...a.label} textAnchor={a.anchor} {...(!detailed && hover(props, i))}>{a.name}</text>
    </g>)}
    {polygons.map(({ points, path, complete }, j) => {
      const s = series[j]!;
      return <g key={j} fill={s.color} {...(detailed && { 'data-hit': j, role: 'group', 'aria-label': pointDescription(chart, j), ...hover(props, j, null) })}>
        <path d={path} stroke={s.color} strokeWidth="2" fill={complete ? s.color : 'none'} fillOpacity="0.12" />
        {points.map((p, i) => p && <g key={i} data-hit={detailed ? undefined : i}
          {...point(props, i, s, detailed ? j : i)}>
          <circle cx={p.x} cy={p.y} r={active === (detailed ? j : i) ? 5 : 3.5} />
          {chart.model.labels && <text x={p.x} y={p.y + size} textAnchor="middle">{s.format(s.values[i]!)}</text>}
        </g>)}
      </g>;
    })}
  </>;
}

function Treemap(props: PlotProps) {
  const { chart, width, height, active } = props;
  const { theme: { surface, size }, categories, color, tree, series } = chart;
  const leaves = treemapLayout(tree!.nodes, width, height);
  if (!leaves.length) return <text x={width / 2} y={height / 2} textAnchor="middle">No positive values</text>;
  return <>{leaves.map(({ index, group, ...box }) => {
    const label = fitText(categories[index]!, box.width - 14, size);
    const value = series[0]!.format(series[0]!.values[index]!);
    return <g key={index} {...hit(props, index)}>
      <rect {...box} fill={color(group)} fillOpacity={active === index ? 0.86 : 0.48} stroke={surface} strokeWidth="2" />
      {box.height > size + 10 && <text x={box.x + 7} y={box.y + size} fontWeight="600">{label}</text>}
      {box.height > 3 * size && textWidth(value, size) < box.width - 14 &&
        <text x={box.x + 7} y={box.y + 2.4 * size}>{value}</text>}
    </g>;
  })}</>;
}

function Heatmap(props: PlotProps) {
  const { chart, width, height, active } = props;
  const { theme: { text, surface, size }, series } = chart;
  const measure = series[0]!, scale = colorScale(measure.values);
  const { left, rows, columns, cells } = heatmapLayout(chart, width, height);
  return <>
    <ColorKey {...{ chart, width, scale }} />
    {columns.map(c => <text key={c.index} x={c.x} y={height - size / 2} textAnchor="middle">{c.text}</text>)}
    {rows.map((r, i) => <text key={i} x={left - 7} y={r.y} textAnchor="end">{r.text}</text>)}
    {cells.map(({ i, value, x, y, width: w, height: h }) => {
      const label = measure.format(value);
      return <g key={i} {...hit(props, i)}>
        <rect x={x} y={y} width={w} height={h} fill={measure.color} fillOpacity={scale.opacity(value)}
          stroke={active === i ? text : surface} />
        {h >= size + 6 && w >= textWidth(label, size) + 8 &&
          <text x={x + w / 2} y={y + h / 2} textAnchor="middle" stroke={surface} strokeWidth="3" paintOrder="stroke">{label}</text>}
      </g>;
    })}
  </>;
}

function Scatter(props: PlotProps) {
  const { chart, width, height, active } = props;
  const { series, categories, model, theme: { size, text, surface } } = chart;
  const { x, y, points, left, right, top, bottom, pad, labels, yLabels, yLabelX, references } =
    useMemo(() => scatterLayout(chart, width, height), [chart, width, height]);
  return <>
    <text x={left} y={size / 2}>{fitText(series[1]!.name, width - left, size)}</text>
    <text x={(left + right) / 2} y={height - size / 2} textAnchor="middle">{fitText(series[0]!.name, right - left, size)}</text>
    {y.ticks.map((t, i) => <g key={t}>
      <line x1={left} x2={right} y1={y.at(t)} y2={y.at(t)} stroke={text} opacity={t ? 0.1 : 0.3} />
      <text x={yLabelX} y={y.at(t)} textAnchor="end" opacity="0.72">{yLabels[i]}</text>
    </g>)}
    {labels.map(label => <g key={label.index}>
      <line x1={x.at(x.ticks[label.index]!)} x2={x.at(x.ticks[label.index]!)} y1={top} y2={bottom}
        stroke={text} opacity={x.ticks[label.index] ? 0.1 : 0.3} />
      <text x={label.x} y={bottom + pad + size / 2} textAnchor="middle" opacity="0.72">{label.text}</text>
    </g>)}
    {points.map(({ cx, cy, r, i }) => <g key={i} {...hit(props, i)}>
      <circle cx={cx} cy={cy} r={r} fill={chart.pointColors![i]} fillOpacity={active === i ? 1 : 0.78} stroke={surface} />
      {model.labels && <text x={cx} y={cy - r - size * 0.6} textAnchor="middle">
        {fitText(categories[i]!, Math.min(cx, width - cx) * 2, size)}
      </text>}
    </g>)}
    <ReferenceLines references={references} surface={surface} />
  </>;
}

function Funnel(props: PlotProps) {
  const { chart, width, height, active } = props;
  const { categories, series, color, theme: { surface, size } } = chart;
  const measure = series[0]!;
  const w = width * 0.46;
  const stages = funnelLayout(measure.values.map(v => v!), w, height);
  return <>{stages.map(({ path, share, center, step }, i) => {
    const detail = `${measure.format(measure.values[i]!)} · ${percent(share)}`;
    const wide = step >= size * 2.5;
    const space = width - w - 16;
    const label = wide ? categories[i]! : `${categories[i]}  ${detail}`;
    return <g key={i} {...hit(props, i)}>
      <path d={path} fill={color(i)} stroke={surface} strokeWidth="2" opacity={active === null || active === i ? 1 : 0.55} />
      {step > size && <text x={w + 12} y={center - (wide ? size * 0.7 : 0)}>{fitText(label, space, size)}</text>}
      {wide && <text x={w + 12} y={center + size * 0.7} fontWeight="600">{fitText(detail, space, size)}</text>}
    </g>;
  })}</>;
}

function Gauge(props: PlotProps) {
  const { chart: { model, series, theme: { text, size } }, width, height } = props;
  const measure = series[0]!, value = measure.values[0] ?? null;
  const { gaugeMin, gaugeMax } = model;
  const { x, y, radius, track, fill } = gaugeLayout(value, gaugeMin, gaugeMax, width, height, size);
  const label = value === null ? 'No value' : measure.format(value);
  const font = Math.min(size * 2.2, size * radius * 1.5 / textWidth(label, size));
  return <g transform={`translate(${x} ${y})`} textAnchor="middle" {...hit(props, 0)}>
    <g fill="none" strokeWidth={radius * 0.16}>
      <path d={track} stroke={text} opacity="0.12" />
      {fill && <path d={fill} stroke={measure.color} />}
    </g>
    <text fontSize={font} fontWeight="600" y={-radius * 0.23}>{label}</text>
    {[-1, 1].map(side => <text key={side} x={side * radius} y={size * 1.4}>
      {fitText(measure.format(side < 0 ? gaugeMin : gaugeMax), width - radius * 2, size)}
    </text>)}
  </g>;
}

function Pie(props: PlotProps) {
  const { chart, width, height, active } = props;
  const { categories, series, color, theme: { surface, size }, hole, model } = chart;
  const measure = series[0]!;
  const { x, y, radius, labels, lineHeight, header } = pieLayout(chart, width, height);
  const { total, slices } = pieSlices(measure.values.map(v => v ?? 0), radius, hole);

  return <>
    {header > 0 && <Legend {...props} />}
    {!total && height >= size && width >= size &&
      <text x={x} y={y} textAnchor="middle">{fitText('No positive values', 2 * radius, size)}</text>}
    {total > 0 && <g transform={`translate(${x} ${y})`}>
      {slices.map(({ path, index }) => <path key={index} d={path} fill={color(index)}
        stroke={surface} strokeWidth="2" opacity={active === null || active === index ? 1 : 0.5} {...hit(props, index)} />)}
      {hole * radius > Math.max(32, size * 2) && <g textAnchor="middle">
        <text y={-size} opacity="0.72">Total</text>
        <text y={size * 0.95} fontSize={size * 1.8} fontWeight="600">{fitText(measure.format(total), 1.85 * hole * radius, size * 1.8)}</text>
      </g>}
    </g>}
    {labels.map((label, i) => {
      const name = categories[i]!;
      const visible = measure.values[i] !== null;
      if (!visible && !model.legend) return null;
      const share = model.labels && visible && total > 0 ? percent(measure.values[i]! / total) : '';
      // The changing percentage describes the toggle. Keep its name stable
      // and let clicks on the percentage reach the full-width target below.
      const shareId = model.legend && share ? `native-${encodeURIComponent(model.id)}-share-${i}` : undefined;
      return <g key={i} transform={`translate(${label.x} ${label.y})`}>
        <g aria-describedby={shareId}
          {...(model.legend ? { ...legendButton(props, name, label.text), ...(visible && hover(props, i)) } : hit(props, i))}>
          <rect width={width - label.x} y={-lineHeight / 2} height={lineHeight} fill={color(i)} fillOpacity={active === i ? 0.1 : 0} />
          <circle cx="6" r="4.5" fill={color(i)} />
          <text x="18">{label.text}</text>
          {i < categories.length - 1 && <line x1="18" x2={width - label.x - 6} y1={lineHeight / 2} y2={lineHeight / 2}
            stroke={chart.theme.text} strokeOpacity="0.1" />}
        </g>
        {share && <text id={shareId} pointerEvents="none" x={width - label.x - 6} textAnchor="end" fontWeight="600">{share}</text>}
      </g>;
    })}
  </>;
}

function Tooltip({ chart, index, width, panel }: { chart: NativeChart; index: number; width: number; panel?: string }) {
  const { categories, theme, series, model, color } = chart;
  const detail = chart.tooltips?.[index];
  // A detailed formatter supersedes the forecast formatter. A future
  // period without a result row has no detail to display.
  if (chart.tooltips && !detail) return null;
  // Keep the interactive keys exposed while the pointer is over a mark.
  // Wide pies put their keys on the right. Other plots reserve a header.
  const sideLegend = model.kind === 'pie' && chart.legend.length && width >= 420;
  const right = model.kind === 'pie' ? !sideLegend : index < categories.length / 2;
  const header = chart.legend.length ? theme.size * 2 : 0;
  const inset = header && !right && width >= 420 ? 48 : 6;
  // The compiler's basic forecast tooltip rounds to two places even
  // when the axis labels use a governed metric format.
  const forecast = series.some(s => s.forecast);
  const forecastValue = (value: number) => displayCell(Math.round(value * 100) / 100);
  return <div role="tooltip" style={{
    position: 'absolute', pointerEvents: 'none', top: header + 6, [right ? 'right' : 'left']: inset, maxWidth: width - inset - 30,
    color: theme.text, background: theme.surface, border: `1px solid ${theme.text}33`,
    borderRadius: 5, padding: '9px 12px', boxShadow: '0 3px 10px #0002', lineHeight: 1.65, overflowWrap: 'anywhere',
  }}>
    {detail ? <>
      <strong>{detail.title}</strong>
      {detail.lines.map((line, i) => <div key={i}>{line}</div>)}
    </> : <>
      <strong>{panel && `${panel} · `}{categories[index]}</strong>
      {series.map((s, i) => {
        if (index >= s.values.length) return null;
        const value = s.values[index];
        return <div key={i} style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <span style={{ width: 8, height: 8, borderRadius: '50%', background: model.kind === 'pie' || model.kind === 'funnel' ? color(index) : chart.pointColors?.[index] ?? chart.waterfall?.[index]?.color ?? s.colors?.[index] ?? s.color }} />
          {s.name}<b style={{ marginLeft: 'auto', paddingLeft: 12 }}>
            {value == null ? 'No value' : forecast ? forecastValue(value) : s.format(value)}
          </b>
        </div>;
      })}
      {series.map((s, i) => {
        const point = s.forecast?.points[index];
        if (!point || point.forecastKind === 'join') return null;
        const label = point.forecastKind === 'future'
          ? `(Forecast): ${forecastValue(point.value)} · ${model.forecast!.predictionInterval}% interval ${forecastValue(point.lower)}–${forecastValue(point.upper)}`
          : `(Forecast fit): ${forecastValue(point.value)}`;
        return <div key={i}>{`${richTextEscape(s.name)} ${label}`}</div>;
      })}
    </>}
  </div>;
}

const plots: Partial<Record<NativeChart['model']['kind'], (props: PlotProps) => React.ReactNode>> = {
  pie: Pie, funnel: Funnel, gauge: Gauge, scatter: Scatter, heatmap: Heatmap, treemap: Treemap, radar: Radar, sankey: Sankey, filledMap: WorldMap, pointMap: WorldMap,
};

interface NativeVisualProps extends ChartInteractionProps {
  compiled: CompiledVisual;
  /** Reuse the chart prepared when the renderer checked coverage. */
  chart?: NativeChart;
}

/** Fixed-size surface, also usable in an SVG smoke test without a browser. */
export function NativePlot({ compiled, chart: prepared, width, height, interaction, onResultSelect }: NativeVisualProps & { width: number; height: number }) {
  const original = useMemo(() => prepared ?? nativeChart(compiled), [compiled, prepared]);
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set());
  const chart = useMemo(() => visibleChart(original, hidden), [original, hidden]);
  const { theme, model, categories, state, panels } = chart;
  const cells = useMemo(() => facetPanels(chart, width, height), [chart, width, height]);
  const [focused, setFocused] = useState(false);
  const [selection, setHover] = useState<{ panel: number; index: number; mark?: Mark } | null>(null);
  const panel = panels ? selection?.panel ?? 0 : 0;
  const current = panels?.[panel]?.chart ?? chart;
  const count = (plot: NativeChart) => plot.series.length ? plot.tooltips?.length ?? plot.categories.length : 0;
  const available = (plot: NativeChart, index: number) => index >= 0 && index < count(plot)
    && (plot.model.kind !== 'pie' || plot.series[0]!.values[index] !== null);
  const active = model.tooltip && selection && available(current, selection.index) ? selection.index : null;
  const enabled = supportsPointSelection(model.kind) && !!(interaction || onResultSelect)
    && (model.kind !== 'waterfall' || chart.waterfall?.some(bar => typeof bar.sourceRowIndex === 'number'));
  function toggle(name: string) {
    setHover(null);
    setHidden(previous => {
      const next = new Set(previous);
      if (!next.delete(name)) next.add(name);
      return next;
    });
  }
  function actions(panelIndex = 0) {
    const item = panels?.[panelIndex];
    const plot = item?.chart ?? chart;
    // Use the exact ordered cells for this panel. Its local row zero can
    // be anywhere in the full table, including after interleaved facets.
    const source = item ? { ...compiled, table: { ...compiled.table, rows: item.rows } } : compiled;
    function select(rowIndex: number, series: number) {
      if (onResultSelect) {
        // Native vertices and deltas identify ordered table rows directly.
        // Their compiled series describe polygons and stacked bars instead.
        const row = plot.radar || plot.waterfall
          ? compiled.resultRow?.(rowIndex)
          : compiled.resultRow?.(rowIndex, panelIndex * model.measures.length + series);
        if (row) onResultSelect(row, compiled);
      } else if (interaction) {
        const value = rowSelection(source, rowIndex);
        if (value) interaction.onSelect(value);
      }
    }
    function highlight(index: number | null, mark?: Mark) {
      setHover(index === null ? null : { panel: panelIndex, index, mark });
    }
    // Only ordered category bands have a continuous row range. Bins,
    // summaries and waterfall breakdowns may reorder or combine rows.
    const brushable = enabled && interaction?.brush && !plots[model.kind] && plot.series.length && !model.breakdown;
    const onBrush: BrushEnd | undefined = brushable ? range => {
      const value = range && brushSelection(source, range);
      if (value) interaction.onSelect(value);
      else interaction.onClear?.();
    } : undefined;
    return { hidden, toggle, highlight, select: enabled ? select : undefined, requireSeries: !!onResultSelect, onBrush };
  }
  function move(step: 1 | -1, fromEdge = false) {
    const origin = fromEdge ? null : active;
    const last = (panels?.length ?? 1) - 1;
    const start = origin === null ? (step === 1 ? 0 : last) : panel;
    for (let p = start; p >= 0 && p <= last; p += step) {
      const plot = panels?.[p]?.chart ?? chart;
      const first = p === panel && origin !== null ? origin + step : step === 1 ? 0 : count(plot) - 1;
      for (let i = first; i >= 0 && i < count(plot); i += step) {
        if (available(plot, i)) return setHover({ panel: p, index: i });
      }
    }
  }
  function inspectedTarget() {
    const mark = selection?.mark;
    if (!enabled || active === null || mark === null) return;
    // A radar polygon or an axis shared by multiple groups has no unique row.
    if (current.radar && !mark) {
      const vertices = current.series.filter(s => s.values[active] != null);
      if (current.tooltips || new Set(vertices.map(s => s.rowIndices?.[active])).size > 1) return;
    }
    const axis = mark?.axis ?? active;
    const series = current.series.find(s => (!mark || s.index === mark.series) && s.values[axis] != null);
    if (!series) return;
    return pointTarget({ chart: current, select: actions(panel).select }, axis, series);
  }
  const Plot = plots[model.kind] ?? Cartesian;
  const descriptionId = `native-${encodeURIComponent(model.id)}-description`;
  const message = state === 'unavailable' ? 'Needs data' : state === 'empty' ? 'No results'
    : model.kind === 'histogram' && !categories.length ? 'No samples'
    : width < 180 || height < 150 ? 'Enlarge chart' : null;
  const target = inspectedTarget();
  const selectionHint = active === null ? enabled && !(current.radar && current.tooltips) : !!target;
  const instructions = model.tooltip && !message
    ? `Arrow keys inspect points · Home and End jump to first and last · ${selectionHint ? 'Enter or Space selects · ' : ''}Escape clears` : '';
  const panelTitle = panels?.[panel]?.title;
  const mark = selection?.mark;
  const announcement = !message && active !== null
    ? [panelTitle, pointDescription(current, mark?.axis ?? active, mark?.series)].filter(Boolean).join(' · ') : '';
  return <div style={{ width, height, position: 'relative', background: theme.surface, fontFamily: theme.font,
    fontSize: theme.size, fontVariantNumeric: 'tabular-nums' }}>
    <svg width={width} height={height} fill={theme.text} dominantBaseline="central" role={message ? 'img' : 'group'}
      aria-label={model.formatting?.altText ?? model.title} aria-describedby={descriptionId} tabIndex={instructions ? 0 : undefined}
      onFocus={event => setFocused(event.target === event.currentTarget)}
      onBlur={() => { setFocused(false); setHover(null); }} onKeyDown={event => {
        if (!instructions || event.target !== event.currentTarget) return;
        switch (event.key) {
          case 'Escape': return setHover(null);
          case 'ArrowRight': case 'Home': move(1, event.key === 'Home'); break;
          case 'ArrowLeft': case 'End': move(-1, event.key === 'End'); break;
          case 'Enter': case ' ': target?.onClick(); break;
          default: return;
        }
        event.preventDefault?.();
      }}>
      <desc id={descriptionId}>{[chartSummary(chart), message ?? instructions].filter(Boolean).join(' ')}</desc>
      {message ? <text x={width / 2} y={height / 2} textAnchor="middle">{message}</text>
        : panels ? <>
          {cells.map(({ cell, frame, title, plot }, i) => {
            const item = panels[i]!;
            const panelId = `${descriptionId}-panel-${i}`;
            return <svg key={i} {...cell} overflow="hidden" data-panel={i} role="group" aria-label={item.title} aria-describedby={panelId}>
              <desc id={panelId}>{chartSummary(item.chart)}</desc>
              {frame && <rect {...frame} />}
              {title && <text {...title} />}
              <svg {...plot} overflow="hidden">
                <Plot {...actions(i)} chart={item.chart} width={plot.width} height={plot.height} active={panel === i ? active : null} />
              </svg>
            </svg>;
          })}
          <g transform={`translate(0 ${height * (1 - chart.grid!.bottomPad / 100)})`}>
            <Legend {...{ chart, width, hidden, toggle }} />
          </g>
        </>
        : <Plot {...actions()} {...{ chart, width, height, active }} />}
    </svg>
    <div role="status" aria-live="polite" style={{
      position: 'absolute', width: 1, height: 1, margin: -1, padding: 0, border: 0,
      overflow: 'hidden', clip: 'rect(0, 0, 0, 0)', whiteSpace: 'nowrap',
    }}>{announcement}</div>
    {focused && instructions && <div aria-hidden="true" style={{
      position: 'absolute', pointerEvents: 'none', bottom: 4, left: 4, right: 4, textAlign: 'center',
      color: theme.text, background: theme.surface, border: `1px solid ${theme.text}33`,
      borderRadius: 4, padding: '4px 8px', fontSize: 12, lineHeight: 1.4,
    }}>{instructions}</div>}
    {!message && active !== null && <Tooltip chart={current} panel={panelTitle} index={active} width={width} />}
  </div>;
}

// The tick set depends on the measured size. A formatter that fails only on
// a later tick must delegate the whole visual, including every facet.
class AxisBoundary extends Component<React.PropsWithChildren<{ compiled: CompiledVisual; fallback: React.ReactNode }>> {
  state = { failed: false, compiled: this.props.compiled };
  static getDerivedStateFromProps(props: NativeVisualProps, state: { compiled: CompiledVisual }) {
    return props.compiled === state.compiled ? null : { compiled: props.compiled, failed: false };
  }
  static getDerivedStateFromError(error: unknown) {
    if (!(error instanceof NativeAxisError)) throw error;
    return { failed: true };
  }
  render() { return this.state.failed ? this.props.fallback : this.props.children; }
}

/** Measure the chart host before paint, then reflow when it resizes. */
export function NativeVisual({ fallback, ...props }: NativeVisualProps & { fallback: React.ReactNode }) {
  const host = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  useLayoutEffect(() => {
    const element = host.current!;
    const measure = () => {
      const width = element.clientWidth, height = element.clientHeight;
      setSize(prev => width === prev.width && height === prev.height ? prev : { width, height });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return <div className="chart" ref={host}>
    {size.width > 0 && size.height > 0 && <AxisBoundary compiled={props.compiled} fallback={fallback}>
      <NativePlot key={props.compiled.model.id} {...props} {...size} />
    </AxisBoundary>}
  </div>;
}
