// A thin scrollbar drawn over a scroll container's content, so it never
// takes width from the content (a native bar squeezes the panel whenever
// it appears). Ported from Kinet's OverlayScrollbar. Wheel, touch and
// keyboard scrolling stay native; the thumb can also be dragged.
// It sits as the container's first child: a zero-height sticky strip keeps
// the track pinned to the visible area while the content scrolls under it.
const MIN_THUMB = 32;
const INSET = 2;

export function attachOverlayScrollbar(scroller) {
  scroller.classList.add("has-overlay-scrollbar");
  const strip = document.createElement("div");
  strip.className = "overlay-scrollbar";
  strip.setAttribute("aria-hidden", "true");
  const thumb = document.createElement("div");
  thumb.className = "overlay-scrollbar-thumb";
  thumb.hidden = true;
  strip.append(thumb);
  scroller.prepend(strip);

  let frame = 0;
  const update = () => {
    frame = 0;
    const view = scroller.clientHeight;
    const total = scroller.scrollHeight;
    const track = view - INSET * 2;
    if (total <= view + 1 || track <= 0) {
      thumb.hidden = true;
      return;
    }
    thumb.hidden = false;
    const size = Math.max(MIN_THUMB, (track * view) / total);
    const progress = scroller.scrollTop / (total - view);
    thumb.style.height = `${size}px`;
    thumb.style.transform = `translateY(${INSET + progress * (track - size)}px)`;
  };
  const schedule = () => {
    if (!frame) frame = requestAnimationFrame(update);
  };
  update();
  scroller.addEventListener("scroll", update, { passive: true });
  scroller.addEventListener("transitionend", schedule);
  // Content height changes: sections opening, view switches, images loading.
  const resize = new ResizeObserver(schedule);
  resize.observe(scroller);
  const watchChildren = () => {
    for (const child of scroller.children) resize.observe(child);
  };
  watchChildren();
  new MutationObserver(() => {
    watchChildren();
    schedule();
  }).observe(scroller, { childList: true, subtree: true, attributes: true, attributeFilter: ["hidden", "class"] });

  // Drag the thumb to scroll.
  thumb.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    thumb.setPointerCapture(e.pointerId);
    thumb.classList.add("is-dragging");
    const startY = e.clientY;
    const startTop = scroller.scrollTop;
    const track = scroller.clientHeight - INSET * 2 - thumb.offsetHeight;
    const range = scroller.scrollHeight - scroller.clientHeight;
    const move = (ev) => {
      if (track > 0) scroller.scrollTop = startTop + ((ev.clientY - startY) / track) * range;
    };
    const up = () => {
      thumb.classList.remove("is-dragging");
      thumb.removeEventListener("pointermove", move);
      thumb.removeEventListener("pointerup", up);
      thumb.removeEventListener("pointercancel", up);
    };
    thumb.addEventListener("pointermove", move);
    thumb.addEventListener("pointerup", up);
    thumb.addEventListener("pointercancel", up);
  });
}
