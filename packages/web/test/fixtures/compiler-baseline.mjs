import assert from 'node:assert/strict';

/** Compare legacy output oracles while checking the metadata added in #313. */
export function withoutBindingAggregation(compiled) {
  const field = ({ aggregation, ...rest }) => {
    assert.equal(aggregation, 'SUM');
    return rest;
  };
  return { ...compiled, model: { ...compiled.model,
    measures: compiled.model.measures.map(field),
    ...(compiled.model.targetMeasure ? { targetMeasure: field(compiled.model.targetMeasure) } : {}),
  } };
}

/** Check #539's per-panel stacks before comparing with the original sort fixtures. */
export function legacySortOutput(compiled) {
  const result = withoutBindingAggregation(compiled);
  if (result.state !== 'ready' || result.model.kind !== 'bar100' || !result.model.facet) return result;
  const series = result.option.series.map(s => {
    assert.equal(s.stack, `percent-${s.xAxisIndex}`);
    return { ...s, stack: 'percent' };
  });
  return { ...result, option: { ...result.option, series } };
}
