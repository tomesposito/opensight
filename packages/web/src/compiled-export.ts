import { compileVisual } from './compiler.js';
import { storeVisualTable } from './visual-export.js';

/**
 * Register the exportable table for the visual a card is actually displaying
 * (issue #363, following #314). The table is the DISPLAYED visual's compiled
 * data-view table — sorts, category/facet limits and table/pivot ordering
 * applied — never the raw query rows.
 *
 * Both author-card paths call this: the standard fixture preview in
 * AuthorCard (which previously registered nothing, so its download reported
 * that no data had loaded while the card showed rows) and LiveAuthorVisual.
 *
 * If the displayed visual cannot compile — the card itself shows the compile
 * error — exportability is cleared (a null table) instead of falling back to
 * raw rows that omit the visual's transformations. Null rows likewise
 * register as a null table: loaded, but nothing to export.
 */
export function registerDisplayedVisualTable(visualId: string, visual: Parameters<typeof compileVisual>[0]): void {
  if (visual.rows === null) {
    storeVisualTable(visualId, null);
    return;
  }
  try {
    const compiled = compileVisual(visual);
    storeVisualTable(visualId, { columns: compiled.table.columns, rows: compiled.table.rows });
  } catch {
    storeVisualTable(visualId, null);
  }
}
