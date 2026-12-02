/** Keep keyboard focus and the visual cue on the same destination after an explicit action. */
export function focusFeedbackTarget(target: HTMLElement | null, highlight = target) {
  if (!target) return;
  target.focus({ preventScroll: true });
  target.scrollIntoView?.({ block: "nearest", inline: "nearest", behavior: "instant" });
  if (window.matchMedia?.("(prefers-reduced-motion: no-preference)").matches) {
    highlight?.animate?.(
      [
        { backgroundColor: "var(--feedback-highlight, #dce9ff)" },
        { backgroundColor: "transparent" },
      ],
      { duration: 720, easing: "ease-out" },
    );
  }
}
