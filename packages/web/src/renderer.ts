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
export interface VisualRenderer {
  compile(input: Parameters<typeof compileVisual>[0]): {
    compiled: CompiledVisual<unknown>;
    renderChart(props: ChartInteractionProps): ReactNode;
  };
}
const echarts: VisualRenderer = {
  compile(input) {
    const compiled = compileVisual(input);
    return { compiled, renderChart: props => createElement(EChartsVisual, { ...props, compiled }) };
  },
};

/** Only a trusted loader can supply an adapter. A tenant preference alone cannot load code. */
export function resolveRenderer(choice: unknown, external?: VisualRenderer): VisualRenderer {
  return choice === 'external' && external ? external : echarts;
}
export const RendererContext = createContext<RendererId | undefined>(undefined);
export function useRenderer(): VisualRenderer {
  return resolveRenderer(useContext(RendererContext));
}
