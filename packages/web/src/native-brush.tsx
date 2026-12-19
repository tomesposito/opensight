import { useEffect, useRef, useState, type PointerEvent, type ReactNode } from 'react';
import type { cartesianLayout } from './native-layout.js';

type Layout = ReturnType<typeof cartesianLayout>;
export type BrushEnd = (range?: [number, number]) => void;

/** Only the category centers inside the drag count. Allow half a pixel for
 * pointer events rounded to integer screen coordinates at either endpoint. */
export function coveredRange(bands: Layout['bands'], start: number, end: number): [number, number] | undefined {
  if (!Number.isFinite(start) || !Number.isFinite(end) || start === end) return;
  const low = Math.min(start, end) - 0.5, high = Math.max(start, end) + 0.5;
  const first = bands.findIndex(band => band.center >= low);
  if (first < 0 || bands[first]!.center > high) return;
  let last = first;
  while (last + 1 < bands.length && bands[last + 1]!.center <= high) last++;
  return [first, last];
}

type Pointer = PointerEvent<SVGGElement>;

export function NativeBrush({ layout, horizontal, onBrush, highlight, children }: {
  layout: Layout; horizontal: boolean; onBrush?: BrushEnd; highlight: (index: null) => void; children: ReactNode;
}) {
  const drag = useRef<{ id: number; start: number; moved: boolean; layout: Layout } | null>(null);
  const suppressClick = useRef(false);
  const [span, setSpan] = useState<[number, number] | null>(null);
  const { left, right, top, bottom, bands } = layout;

  // The SVG may be scaled or nested inside a translated facet viewport.
  function coordinate(event: Pointer) {
    const matrix = event.currentTarget.getScreenCTM();
    if (!matrix || matrix.a * matrix.d === matrix.b * matrix.c) return;
    const { a, b, c, d, e, f } = matrix.inverse();
    const value = horizontal ? b * event.clientX + d * event.clientY + f : a * event.clientX + c * event.clientY + e;
    if (!Number.isFinite(value)) return;
    return Math.max(horizontal ? top : left, Math.min(horizontal ? bottom : right, value));
  }

  function cancel() {
    if (!drag.current) return;
    drag.current = null;
    suppressClick.current = true;
    setSpan(null);
    onBrush?.();
  }
  const dragging = span !== null;
  useEffect(() => {
    if (!dragging || typeof window === 'undefined') return;
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') cancel(); };
    window.addEventListener('keydown', escape);
    return () => window.removeEventListener('keydown', escape);
  }, [dragging, onBrush]);

  if (!onBrush) return <>{children}</>;
  function down(event: Pointer) {
    if (event.button !== 0 || !event.isPrimary || drag.current) return;
    suppressClick.current = false;
    const start = coordinate(event);
    if (start === undefined) return;
    // Keep ordinary clicks on the original mark. Its hover circle can
    // disappear mid-gesture, so capture on the stable point group or band.
    const target = (event.target as SVGElement).closest('[data-point], [data-hit], [data-forecast]');
    if (!target) return;
    target.setPointerCapture(event.pointerId);
    drag.current = { id: event.pointerId, start, moved: false, layout };
  }
  function update(event: Pointer, finish: boolean) {
    const current = drag.current;
    if (!current || current.id !== event.pointerId) return;
    const end = coordinate(event);
    if (end === undefined || layout !== current.layout) return cancel();
    const { start } = current;
    // Ignore small movements during an ordinary click or tap.
    if (Math.abs(end - start) >= 3) current.moved = true;
    if (!finish) {
      if (current.moved) {
        highlight(null);
        setSpan([Math.min(start, end), Math.max(start, end)]);
      }
      return;
    }
    drag.current = null;
    setSpan(null);
    if (!current.moved) return;
    suppressClick.current = true;
    onBrush?.(coveredRange(bands, start, end));
  }
  function interrupted(event: Pointer) {
    if (drag.current?.id === event.pointerId) cancel();
  }
  return <g style={{ touchAction: 'none', userSelect: 'none' }}
    onPointerDown={down} onPointerMove={event => update(event, false)} onPointerUp={event => update(event, true)}
    onPointerCancel={interrupted} onLostPointerCapture={interrupted}
    onClickCapture={event => {
      // Browsers can synthesize a click after a captured drag.
      if (suppressClick.current) event.stopPropagation();
    }}>
    {children}
    {span && <rect data-brush="" pointerEvents="none" fill="#2673c9" fillOpacity="0.18" stroke="#2673c9"
      {...(horizontal ? { x: left, y: span[0], width: right - left, height: span[1] - span[0] }
        : { x: span[0], y: top, width: span[1] - span[0], height: bottom - top })} />}
  </g>;
}
