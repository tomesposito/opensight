import { percent, type NativeChart } from './native-chart.js';
import { colorValid } from './themes.js';

function luminance(color: string) {
  if (!colorValid(color)) throw new Error('Expected a #rrggbb color');
  const linear = (offset: number) => {
    const channel = parseInt(color.slice(offset, offset + 2), 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * linear(1) + 0.7152 * linear(3) + 0.0722 * linear(5);
}

/** WCAG 2.x contrast of two opaque sRGB colors. */
export function contrastRatio(foreground: string, background: string) {
  const a = luminance(foreground), b = luminance(background);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

/** A mark uses its original series index. Inspecting a category reads all visible measures. */
export function pointDescription(chart: NativeChart, index: number, seriesIndex?: number): string {
  const { categories, model, series, total, tooltips } = chart;
  // Detailed radar inspection addresses a polygon, not an axis. When fields
  // are hidden, keep the formatter's exact choice of what may be read out.
  if (tooltips && (model.tooltipDetail?.hiddenFields.length || (chart.radar && seriesIndex === undefined))) {
    const detail = tooltips[chart.radar && seriesIndex !== undefined
      ? series.findIndex(s => s.index === seriesIndex) : index];
    if (detail) return [detail.title, ...detail.lines].join(', ') + '.';
  }
  const parts = categories[index] ? [categories[index]] : [];
  for (const s of series) {
    if (seriesIndex !== undefined && s.index !== seriesIndex) continue;
    if (index >= s.values.length) continue; // Forecast-only periods have no actual value.
    const value = s.values[index];
    parts.push(`${s.name} ${value == null ? 'No value' : s.format(value)}`);
    if (value != null && total !== undefined && (total > 0 || model.kind === 'funnel')) {
      parts.push(`${percent(total ? value / total : 0)} of total`);
    }
  }
  return parts.length ? parts.join(', ') + '.' : '';
}

const kinds: Partial<Record<NativeChart['model']['kind'], string>> = {
  bar100: '100% stacked bar chart', combo: 'combination chart', box: 'box plot', scatter: 'scatter plot',
  filledMap: 'filled map', pointMap: 'point map', sankey: 'Sankey diagram', gauge: 'gauge',
  heatmap: 'heatmap', treemap: 'treemap', histogram: 'histogram',
};

export function chartSummary({ model, categories, series, panels }: NativeChart): string {
  const kind = kinds[model.kind] ?? `${model.kind} chart`;
  const count = panels?.reduce((sum, panel) => sum + panel.chart.categories.length, 0) ?? categories.length;
  const names = (panels?.[0]?.chart.series ?? series).map(s => s.name).join(', ');
  return `${model.title}, ${kind} with ${count} ${count === 1 ? 'point' : 'points'}${names ? ' for ' + names : ''}.`;
}

interface SeriesCue {
  dash?: string;
  marker: 'circle' | 'square' | 'triangle' | 'diamond' | 'cross';
}

const cues: readonly SeriesCue[] = [
  { marker: 'circle' },
  { marker: 'square', dash: '8 4' },
  { marker: 'triangle', dash: '1 4' },
  { marker: 'diamond', dash: '8 4 1 4' },
  { marker: 'cross', dash: '4 4' },
];

export function seriesCue(index: number): Readonly<SeriesCue> {
  return cues[index % cues.length]!;
}
