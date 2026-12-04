import { createContext, useContext, type ComponentType } from 'react';
import type { RendererId } from '@opensight/embedding-sdk/renderer';
import { compileVisual, type CompiledVisual } from './compiler.js';
import { EChartsVisual } from './EChartsVisual.js';
import type { Row } from './model.js';
import type { VisualInteraction } from './visual-selection.js';

export type SelectResult = (row: Row, compiled: CompiledVisual) => void;
export interface ChartProps {
  compiled: CompiledVisual;
  interaction?: VisualInteraction;
  onResultSelect?: SelectResult;
}
export interface VisualRenderer {
  compile: typeof compileVisual;
  Chart: ComponentType<ChartProps>;
}
const echarts: VisualRenderer = { compile: compileVisual, Chart: EChartsVisual };

/** Only a trusted loader can supply an adapter. A tenant preference alone cannot load code. */
export function resolveRenderer(choice: unknown, external?: VisualRenderer): VisualRenderer {
  return choice === 'external' && external ? external : echarts;
}
export const RendererContext = createContext<RendererId | undefined>(undefined);
export function useRenderer(): VisualRenderer {
  return resolveRenderer(useContext(RendererContext));
}
