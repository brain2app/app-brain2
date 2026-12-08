import { describe, expect, it } from "vitest";
import { focusOnMount, keepSelection } from "./selection";

describe("terminal selection", () => {
  it("keeps the active terminal when a background terminal appears", () => {
    expect(keepSelection(["a", "wf"], "a", "a")).toEqual({ activeId: "a", focusId: "a" });
  });

  it("a terminal created by a workflow becomes active without taking the focus", () => {
    const sel = keepSelection(["wf"], null, null);
    expect(sel).toEqual({ activeId: "wf", focusId: null });
    expect(focusOnMount("wf", sel.activeId, sel.focusId)).toBe(false);
  });

  it("drops the focus of a terminal that is gone", () => {
    expect(keepSelection(["b"], "a", "a")).toEqual({ activeId: "b", focusId: null });
    expect(keepSelection([], "a", "a")).toEqual({ activeId: null, focusId: null });
  });

  it("focuses a terminal the user activated", () => {
    expect(focusOnMount("a", "a", "a")).toBe(true);
    expect(focusOnMount("b", "a", "a")).toBe(false);
  });
});
