import { createContext, createElement, useContext, type ReactNode } from 'react';
import type { RendererId } from '@opensight/embedding-sdk/renderer';
import { compileVisual, type CompiledVisual } from './compiler.js';
import { EChartsVisual } from './EChartsVisual.js';
import type { Row } from './model.js';
import type { VisualInteraction } from './visual-selection.js';

export type SelectResult = (row: Row, compiled: CompiledVisual<unknown>) => void;
export interface ChartInteractionProps {
  interaction?: VisualInteraction;
  onResultSelect?: SelectResult;
}
export type RendererUsed = 'echarts' | 'external';
export interface VisualRenderer {
  compile(input: Parameters<typeof compileVisual>[0]): {
    compiled: CompiledVisual<unknown>;
    /** Which renderer this visual actually uses (issue #414 per-visual fallback). */
    rendererUsed?: RendererUsed;
    renderChart(props: ChartInteractionProps): ReactNode;
  };
}
const echarts: VisualRenderer = {
  compile(input) {
    const compiled = compileVisual(input);
    return { compiled, rendererUsed: 'echarts', renderChart: props => createElement(EChartsVisual, { ...props, compiled }) };
  },
};

/** Only a trusted loader can supply an adapter. A tenant preference alone cannot load code. */
export function resolveRenderer(choice: unknown, external?: VisualRenderer): VisualRenderer {
  return choice === 'external' && external ? external : echarts;
}
export const RendererContext = createContext<RendererId | undefined>(undefined);
/** The loaded external adapter, supplied only by the trusted loader (issue #414). Absent means ECharts. */
export const ExternalRendererContext = createContext<VisualRenderer | undefined>(undefined);
/** True only on the authoring surface; viewers never see renderer notices (issue #414). */
export const AuthoringContext = createContext(false);
export function useRenderer(): VisualRenderer {
  return resolveRenderer(useContext(RendererContext), useContext(ExternalRendererContext));
}
