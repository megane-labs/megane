import { afterEach, describe, expect, it } from "vitest";
import { isKeyTarget } from "@/logic/keyTarget";

/** An element that can hold the focus. */
function add(parent: Element = document.body): HTMLElement {
  const el = parent.appendChild(document.createElement("div"));
  el.tabIndex = -1;
  return el;
}

afterEach(() => {
  document.body.innerHTML = "";
});

describe("isKeyTarget", () => {
  it("is the viewer that holds the focus, itself or in one of its controls", () => {
    const viewer = add();
    const other = add();
    viewer.focus();
    expect([isKeyTarget(viewer), isKeyTarget(other)]).toEqual([true, false]);
    add(other).focus();
    expect([isKeyTarget(viewer), isKeyTarget(other)]).toEqual([false, true]);
  });

  it("is no viewer when something else holds the focus, not even around the viewer", () => {
    const cell = add();
    const viewer = add(cell);
    cell.focus();
    expect(isKeyTarget(viewer)).toBe(false);
  });

  it("is every viewer on screen when nothing holds the focus", () => {
    const viewer = add();
    const hidden = add();
    // jsdom has no layout, and no checkVisibility().
    hidden.checkVisibility = () => false;
    viewer.checkVisibility = () => true;
    expect([isKeyTarget(viewer), isKeyTarget(hidden), isKeyTarget(add())]).toEqual([
      true,
      false,
      true,
    ]);
  });
});
