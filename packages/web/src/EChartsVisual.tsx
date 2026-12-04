import { useEffect, useRef } from 'react';
import { init } from './echarts.js';
import { insightGraphic } from './insight-graphic.js';
import { LIGHT_THEME } from './themes.js';
import { rowSelection, brushSelection } from './visual-selection.js';
import type { CompiledVisual } from './compiler.js';
import type { ChartInteractionProps } from './renderer.js';

export function EChartsVisual({ compiled, interaction, onResultSelect }: ChartInteractionProps & { compiled: CompiledVisual }) {
  const { option, model: { title } } = compiled;
  const container = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!container.current) return;
    const chart = init(container.current, undefined, { renderer: 'svg' });
    chart.setOption(interaction?.brush ? { ...option, brush: { toolbox: ['lineX', 'clear'], xAxisIndex: 0, brushMode: 'single', throttleType: 'debounce', throttleDelay: 100 } } : option, { notMerge: true });
    if (onResultSelect) chart.on('click', event => {
      if (event.componentType !== 'series' || typeof event.seriesIndex !== 'number') return;
      const row = compiled.resultRow?.(event.dataIndex, event.seriesIndex);
      if (row) onResultSelect(row, compiled);
    });
    if (interaction) {
      chart.on('click', event => { if (!['wordCloud', 'histogram', 'box', 'treemap', 'filledMap', 'sankey'].includes(compiled.model.kind) && (event.componentType === 'series' && typeof event.dataIndex === 'number')) { const selection = rowSelection(compiled, event.dataIndex); if (selection) interaction.onSelect(selection); } });
      if (interaction.brush) chart.on('brushEnd', (event: unknown) => {
        const areas = (event as { areas?: { coordRange?: unknown }[] }).areas;
        if (!areas?.length) interaction.onClear?.();
        else { const selection = brushSelection(compiled, areas[0]?.coordRange); if (selection) interaction.onSelect(selection); }
      });
    }
    const resize = () => {
      if (compiled.narrative && container.current) {
        const style = option.textStyle as { fontFamily?: string; color?: string };
        const layout = insightGraphic(compiled.narrative, { ...LIGHT_THEME, fontFamily: style.fontFamily ?? LIGHT_THEME.fontFamily, textColor: style.color ?? LIGHT_THEME.textColor }, compiled.model.formatting?.fontSize, container.current.clientWidth);
        chart.resize({ width: container.current.clientWidth, height: Math.max(container.current.clientHeight, layout.height) });
        chart.setOption({ graphic: layout.graphic }, { replaceMerge: ['graphic'] });
      } else chart.resize();
    };
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(container.current);
    return () => { observer.disconnect(); chart.dispose(); };
  }, [option, compiled, interaction, onResultSelect]);
  // Separate roots keep disposal of the old ECharts host from clearing the new nested host.
  if (compiled.kpiTarget || compiled.kpiTrendArrow) return <div key="kpi-adornments" className="chart" role="img" aria-label={`${compiled.model.formatting?.altText ?? title}. ${compiled.kpiTarget ? `Target: ${compiled.kpiTarget.label}.` : ''} ${compiled.kpiTarget?.progress?.label ?? ''} ${compiled.kpiTrendArrow?.label ?? ''}`}>
    <div ref={container} style={{ width: '100%', height: '100%' }} aria-hidden="true" />
    {compiled.kpiTarget?.progress && <span className="sr-only" role="progressbar" aria-label="Progress toward target" aria-valuemin={0} aria-valuemax={100} aria-valuenow={compiled.kpiTarget.progress.percent} aria-valuetext={compiled.kpiTarget.progress.label} />}
  </div>;
  return <div key="chart" ref={container} className={`chart${compiled.narrative ? ' insight-chart' : ''}`} role="img" aria-label={compiled.model.formatting?.altText ?? (compiled.narrative ? `${title}. ${compiled.narrative.text}` : title)} />;
}
