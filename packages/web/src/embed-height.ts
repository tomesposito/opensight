/** Measure the in-flow boxes, excluding any space used to fill the iframe viewport. */
export function observeEmbedHeight(boxes: readonly Element[], report: (height: number) => void) {
  const view = boxes[0]?.ownerDocument.defaultView;
  if (!view) return;
  let last: number | undefined;
  const measure = () => {
    const height = Math.ceil(boxes.reduce((sum, box) => sum + box.getBoundingClientRect().height, 0));
    if (!Number.isFinite(height) || height < 0 || height === last) return;
    last = height;
    report(height);
  };
  // A ready render can commit synchronously inside the transport's ready()
  // call. Wait until the ready message has been sent before reporting layout.
  const initial = view.requestAnimationFrame(measure);
  const observer = typeof view.ResizeObserver === 'function' ? new view.ResizeObserver(measure) : undefined;
  for (const box of boxes) observer?.observe(box, { box: 'border-box' });
  const fallback = observer ? undefined : view.setInterval(measure, 500);
  view.addEventListener('resize', measure);
  return () => {
    view.cancelAnimationFrame(initial);
    observer?.disconnect();
    if (fallback !== undefined) view.clearInterval(fallback);
    view.removeEventListener('resize', measure);
  };
}
