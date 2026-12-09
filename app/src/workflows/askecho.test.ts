import { describe, expect, it } from "vitest";
import { CATALOG, summary } from "./catalog";
import {
  ASKECHO_DEFAULTS, DEFAULT_TIMEOUT_MIN, OUTPUT_OPTIONS, askEchoError, askEchoOf, askEchoPatch, askEchoStepLabel, askEchoSummary,
  parseTimeout, timeoutLabel,
} from "./askecho";

const names = {
  vault: (id?: string) => (id === "v1" ? "Notes" : undefined),
  repo: (id?: string) => (id === "r1" ? "app" : undefined),
  echo: (id?: string) => (id === "e1" ? "Ada" : undefined),
  calendar: () => undefined,
};

describe("Ask an echo data", () => {
  it("is still the stored agent type, labelled Ask an echo, with the defaults", () => {
    const kind = CATALOG.find((k) => k.type === "agent")!;
    expect(kind.label).toBe("Ask an echo");
    expect(kind.group).toBe("do");
    expect(kind.defaults).toEqual(ASKECHO_DEFAULTS);
    expect(askEchoOf(kind.defaults)).toEqual({ echo_id: "", folder: null, ...ASKECHO_DEFAULTS });
  });

  it("reads older nodes with the defaults they ran with (60 minutes, full output)", () => {
    const v = askEchoOf({ echo_id: "e1", prompt: "Hi", folder: { kind: "vault", id: "v1" } });
    expect(v).toEqual({ echo_id: "e1", prompt: "Hi", folder: { kind: "vault", id: "v1" }, timeout_min: 60, output: "full" });
    expect(askEchoOf({ folder: {} }).folder).toBeNull();
    expect(askEchoOf({ folder: { kind: "disk", id: "x" } }).folder).toBeNull();
    expect(askEchoOf({ prompt: "" }).prompt).toBe("{{input}}");
    expect(askEchoOf({ output: "weird", timeout_min: 0 })).toMatchObject({ output: "full", timeout_min: DEFAULT_TIMEOUT_MIN });
  });

  it("saves the whole new shape", () => {
    const v = askEchoOf({ echo_id: "e1" });
    expect(askEchoPatch({ ...v, output: "last", timeout_min: 15 })).toEqual({
      echo_id: "e1", prompt: "{{input}}", folder: null, timeout_min: 15, output: "last",
    });
  });

  it("parses timeouts like the backend", () => {
    expect(parseTimeout(undefined)).toBe(60);
    expect(parseTimeout("")).toBe(60);
    expect(parseTimeout("30")).toBe(30);
    expect(parseTimeout(2.6)).toBe(3);
    expect(parseTimeout(0)).toBeNull();
    expect(parseTimeout(1441)).toBeNull();
    expect(parseTimeout("soon")).toBeNull();
    expect(parseTimeout(true)).toBeNull();
    expect(timeoutLabel(45)).toBe("45 min");
    expect(timeoutLabel(60)).toBe("1 h");
    expect(timeoutLabel(90)).toBe("1 h 30 min");
  });

  it("offers full output and last message", () => {
    expect(OUTPUT_OPTIONS.map((o) => o.id)).toEqual(["full", "last"]);
  });

  it("summarises the node on the canvas", () => {
    expect(askEchoSummary({}, undefined)).toBe("Pick an echo");
    expect(askEchoSummary({ echo_id: "gone" }, undefined)).toBe("Missing echo");
    expect(summary({ id: "a", type: "agent", x: 0, y: 0, data: { echo_id: "e1", folder: { kind: "repo", id: "r1" } } }, names)).toBe("Ada · in app");
    expect(summary({ id: "a", type: "agent", x: 0, y: 0, data: { echo_id: "e1", timeout_min: 90, output: "last" } }, names))
      .toBe("Ada · max 1 h 30 min · last message");
  });

  it("explains what is missing", () => {
    expect(askEchoError(askEchoOf({}), false)).toMatch(/Pick the echo/);
    expect(askEchoError(askEchoOf({ echo_id: "x" }), false)).toMatch(/doesn't exist/);
    expect(askEchoError(askEchoOf({ echo_id: "e1" }), true)).toBeNull();
    expect(askEchoStepLabel({ echo: "Ada" })).toBe("answered by Ada");
    expect(askEchoStepLabel({})).toBeNull();
  });
});
