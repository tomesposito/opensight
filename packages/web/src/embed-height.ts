/** The app wrapper sizes to its contents. The fixed frame fills at least 100vh,
 * so count its stacked children and padding, excluding flexible margins. */
export function observeEmbedHeight(root: Element, report: (height: number) => void) {
  const view = root.ownerDocument.defaultView;
  if (!view) return;
  const parts = root.classList.contains('embed-frame') ? [...root.children] : [];
  const contentHeight = () => {
    if (!parts.length) return root.getBoundingClientRect().height;
    const style = view.getComputedStyle(root);
    const inset = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom)
      + parseFloat(style.borderTopWidth) + parseFloat(style.borderBottomWidth);
    return parts.reduce((sum, part) => sum + part.getBoundingClientRect().height, inset);
  };
  let last: number | undefined;
  const measure = () => {
    const height = Math.ceil(contentHeight());
    if (!Number.isFinite(height) || height < 0 || height === last) return;
    last = height;
    report(height);
  };
  // A ready render can commit synchronously inside the transport's ready()
  // call. Wait until the ready message has been sent before reporting layout.
  const initial = view.requestAnimationFrame(measure);
  const observer = typeof view.ResizeObserver === 'function' ? new view.ResizeObserver(measure) : undefined;
  for (const box of [root, ...parts]) observer?.observe(box, { box: 'border-box' });
  const fallback = observer ? undefined : view.setInterval(measure, 500);
  view.addEventListener('resize', measure);
  return () => {
    view.cancelAnimationFrame(initial);
    observer?.disconnect();
    if (fallback !== undefined) view.clearInterval(fallback);
    view.removeEventListener('resize', measure);
  };
}
