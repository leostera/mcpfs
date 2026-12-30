// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useCategoryRail } from "../../web/use-category-rail";

const observers: Array<{ disconnect: ReturnType<typeof vi.fn> }> = [];
let root: Root;
let host: HTMLDivElement;
function Harness({ shown = true, category = "all" }) {
  const ref = useCategoryRail(category);
  return shown ? createElement("ul", { ref },
    createElement("li", null, createElement("button", { className: "cat-btn", "aria-pressed": category === "all" }, "All")),
    createElement("li", null, createElement("button", { className: "cat-btn", "aria-pressed": category === "custom" }, "Custom")),
  ) : createElement("h1", null, "Server detail");
}
function layout() {
  const rail = host.querySelector("ul")!;
  const button = [...rail.querySelectorAll("button")].find((node) => node.textContent === "Custom")!;
  Object.defineProperty(rail, "clientWidth", { configurable: true, value: 160 });
  Object.defineProperty(rail, "scrollWidth", { configurable: true, value: 400 });
  vi.spyOn(rail, "getBoundingClientRect").mockImplementation(() => ({
    x: 0, y: 0, left: 0, top: 0, right: 160, bottom: 44, width: 160, height: 44,
  } as DOMRect));
  vi.spyOn(button, "getBoundingClientRect").mockImplementation(() => ({
    x: 220 - rail.scrollLeft, y: 0, left: 220 - rail.scrollLeft, top: 0,
    right: 300 - rail.scrollLeft, bottom: 44, width: 80, height: 44,
  } as DOMRect));
  return { rail, button };
}
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  observers.length = 0;
  vi.stubGlobal("ResizeObserver", class {
    observe = vi.fn();
    disconnect = vi.fn();
    constructor() { observers.push(this); }
  });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it("reveals focused filters without scrolling the document, and reattaches after detail -> list", async () => {
  const scrollWindow = vi.spyOn(window, "scrollTo");
  await act(async () => root.render(createElement(Harness)));
  const first = layout();
  first.button.focus();
  expect(first.rail.scrollLeft).toBe(144);
  expect(document.activeElement).toBe(first.button);
  expect(scrollWindow).not.toHaveBeenCalled();
  await act(async () => root.render(createElement(Harness, { shown: false })));
  expect(observers[0]?.disconnect).toHaveBeenCalledOnce();
  await act(async () => root.render(createElement(Harness)));
  expect(observers).toHaveLength(2);
  const returned = layout();
  returned.button.focus();
  expect(returned.rail).not.toBe(first.rail);
  expect(returned.rail.scrollLeft).toBe(144);
});

it("reveals a changed active filter and disconnects the previous observer", async () => {
  await act(async () => root.render(createElement(Harness)));
  const { rail } = layout();
  await act(async () => root.render(createElement(Harness, { category: "custom" })));
  expect(rail.scrollLeft).toBe(144);
  expect(observers[0]?.disconnect).toHaveBeenCalledOnce();
  expect(observers).toHaveLength(2);
});
