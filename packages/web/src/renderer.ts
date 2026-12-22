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
    let chart: NativeChart | undefined;
    try { chart = nativeChart(compiled); }
    catch {
      // Unsupported kinds, invalid formatters or misaligned compiled data
      // cannot be drawn reliably. Delegate the whole visual, facets included.
      chart = undefined;
    }

    let selectable: CompiledVisual | undefined;
    return {
      compiled,
      rendererUsed: chart ? 'native' : 'echarts',
      renderChart(props) {
        // A callback supplied after compilation still needs the compiler's row map.
        const source = props.onResultSelect && !compiled.resultRow
          ? selectable ??= compileVisual({ ...input, selectRows: true })
          : compiled;
        // The same callbacks and source also apply if a measured tick fails.
        const fallback = createElement(EChartsVisual, { ...props, compiled: source });
        return chart ? createElement(NativeVisual, { ...props, compiled: source, chart, fallback }) : fallback;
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
