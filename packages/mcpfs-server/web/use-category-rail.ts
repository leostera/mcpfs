import { useCallback } from "react";

/** Reveal within the rail only: never scroll the document or move focus. */
export function observeCategoryRail(rail: HTMLUListElement) {
  function reveal(button: HTMLElement) {
    if (rail.scrollWidth <= rail.clientWidth) return;
    const viewport = rail.getBoundingClientRect();
    const bounds = button.getBoundingClientRect();
    const left = viewport.left + rail.clientLeft + 4;
    const right = viewport.left + rail.clientLeft + rail.clientWidth - 4;
    if (bounds.left < left) rail.scrollLeft += bounds.left - left;
    else if (bounds.right > right) rail.scrollLeft += bounds.right - right;
  }

  function revealCurrent() {
    const focused = document.activeElement;
    const button = focused instanceof HTMLElement && rail.contains(focused) && focused.matches(".cat-btn")
      ? focused
      : rail.querySelector<HTMLElement>('.cat-btn[aria-pressed="true"]');
    if (button) reveal(button);
  }

  function revealFocused(event: FocusEvent) {
    if (event.target instanceof HTMLElement && event.target.matches(".cat-btn")) reveal(event.target);
  }

  rail.addEventListener("focusin", revealFocused);
  const observer = new ResizeObserver(revealCurrent);
  observer.observe(rail);
  // Counts can change button widths without resizing the rail itself.
  for (const button of rail.querySelectorAll(".cat-btn")) observer.observe(button);
  revealCurrent();
  return () => {
    rail.removeEventListener("focusin", revealFocused);
    observer.disconnect();
  };
}

export function useCategoryRail(activeCategory: string) {
  // React 19 callback-ref cleanup follows the actual list DOM, including detail -> list navigation.
  return useCallback((rail: HTMLUListElement | null) => rail ? observeCategoryRail(rail) : undefined, [activeCategory]);
}
