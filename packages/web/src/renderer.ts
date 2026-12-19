import { createContext, createElement, useContext, type ReactNode } from 'react';
import type { RendererId } from '@opensight/embedding-sdk/renderer';
import { compileVisual, type CompiledVisual } from './compiler.js';
import { EChartsVisual } from './EChartsVisual.js';
import { nativeChart, type NativeChart } from './native-chart.js';
import { NativeVisual } from './native-renderer.js';
import type { Row } from './model.js';
import type { VisualInteraction } from './visual-selection.js';

export type SelectResult = (row: Row, compiled: CompiledVisual<unknown>) => void;
export interface ChartInteractionProps {
  interaction?: VisualInteraction;
  onResultSelect?: SelectResult;
}
export type RendererUsed = RendererId;
export interface VisualRenderer {
  compile(input: Parameters<typeof compileVisual>[0]): {
    compiled: CompiledVisual<unknown>;
    /** Which renderer this visual actually uses (issue #414 per-visual fallback). */
    rendererUsed?: RendererUsed;
    renderChart(props: ChartInteractionProps): ReactNode;
  };
}
function echartsResult(compiled: CompiledVisual): ReturnType<VisualRenderer['compile']> {
  return { compiled, rendererUsed: 'echarts', renderChart: props => createElement(EChartsVisual, { ...props, compiled }) };
}
const echarts: VisualRenderer = {
  compile: input => echartsResult(compileVisual(input)),
};
const native: VisualRenderer = {
  compile(input) {
    const compiled = compileVisual(input);
    if (input.selectRows === true) return echartsResult(compiled);
    let chart: NativeChart;
    try { chart = nativeChart(compiled); }
    catch { return echartsResult(compiled); }

    let selectable: CompiledVisual | undefined;
    return {
      compiled,
      rendererUsed: 'native',
      renderChart(props) {
        // A late selection callback also needs the ECharts row mapping (#437).
        if (props.onResultSelect) {
          selectable ??= compileVisual({ ...input, selectRows: true });
          return createElement(EChartsVisual, { ...props, compiled: selectable });
        }
        return props.interaction
          ? createElement(EChartsVisual, { ...props, compiled })
          : createElement(NativeVisual, { compiled, chart, fallback: createElement(EChartsVisual, { compiled }) });
      },
    };
  },
};

/** Only a trusted loader can supply an adapter. A tenant preference alone cannot load code. */
export function resolveRenderer(choice: unknown, external?: VisualRenderer): VisualRenderer {
  if (choice === 'native') return native;
  return choice === 'external' && external ? external : echarts;
}
export const RendererContext = createContext<RendererId | undefined>(undefined);
/** The trusted loader supplies this adapter. Without it, external choices use ECharts (#414). */
export const ExternalRendererContext = createContext<VisualRenderer | undefined>(undefined);
/** True only on the authoring surface; viewers never see renderer notices (issue #414). */
export const AuthoringContext = createContext(false);
export function useRenderer(): VisualRenderer {
  return resolveRenderer(useContext(RendererContext), useContext(ExternalRendererContext));
}
