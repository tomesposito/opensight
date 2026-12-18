import type { CompiledVisual } from './compiler.js';
import { LIGHT_THEME } from './themes.js';

// Match displayCell's precision without pulling the compiler into this bundle.
const number = new Intl.NumberFormat('en-US', { maximumFractionDigits: 12 });

/** The compiler already ordered, aggregated and validated the cells. A single
 * category followed by measures is the data contract for native SVG.
 * Read the resolved theme from the option, including embed and visual overrides.
 * No runtime compiler, chart library, or second query in the renderer. */
export function nativeChart({ model, option, table, state }: CompiledVisual) {
  const { kind, formatting } = model;
  if ((kind !== 'bar' && kind !== 'line' && kind !== 'area' && kind !== 'pie')
    || model.dimensions.length !== 1 || model.facet || model.forecast?.enabled
    || model.referenceLines?.length || formatting?.rules?.length || model.tooltipDetail?.type === 'detailed') {
    throw new Error(`Native SVG does not support this ${kind} configuration`);
  }

  const palette = Array.isArray(option.color) && option.color.length && option.color.every(c => typeof c === 'string')
    ? option.color : LIGHT_THEME.palette;
  const color = (index: number) => palette[index % palette.length]!;
  const style = option.textStyle;
  const theme = {
    text: typeof style?.color === 'string' ? style.color : LIGHT_THEME.textColor,
    surface: typeof option.backgroundColor === 'string' ? option.backgroundColor : LIGHT_THEME.surface,
    font: style?.fontFamily ?? LIGHT_THEME.fontFamily,
    size: formatting?.fontSize ?? 12,
  };
  const categories = table.rows.map(([value]) => typeof value === 'number' ? number.format(value) : String(value ?? '(null)'));
  const series = model.measures.map((field, index) => {
    const metric = formatting?.metricFormats?.[field.column];
    const decimals = metric?.decimalPlaces ?? formatting?.decimalPlaces;
    const format = new Intl.NumberFormat('en-US', {
      style: metric?.style === 'number' ? 'decimal' : metric?.style,
      currency: metric?.currency, minimumFractionDigits: decimals, maximumFractionDigits: decimals ?? 12,
    });
    return {
      name: table.columns[index + 1]!, color: color(index), format: format.format,
      values: table.rows.map(row => {
        const value = row[index + 1];
        if (typeof value !== 'number' && value !== null) throw new Error('Expected a numeric measure');
        return value;
      }),
    };
  });
  // In the compiler both radii are percentages of the same half-dimension.
  const hole = Number.parseFloat(model.innerRadius) / 70;
  const legend = kind === 'pie' ? categories.map((name, i) => ({ name, color: color(i) })) : series;
  return { model, state, theme, categories, series, hole, legend: model.legend ? legend : [], color };
}

export type NativeChart = ReturnType<typeof nativeChart>;
