import { describe, expect, it } from "vitest";
import { SETVAR_DEFAULTS, nameError, sanitizeName, setVarOf, setVarStepLabel, setVarSummary } from "./setvar";

describe("SET VARIABLE", () => {
  it("fills the defaults", () => {
    expect(setVarOf({})).toEqual(SETVAR_DEFAULTS);
    expect(setVarOf({ name: "A", value: "x", scope: "run" })).toEqual({ name: "A", value: "x", scope: "run" });
    expect(setVarOf({ scope: "weird" }).scope).toBe("global");
  });

  it("makes typed names env-var safe", () => {
    expect(sanitizeName("report dir")).toBe("REPORT_DIR");
    expect(sanitizeName("my-var.2!")).toBe("MY_VAR_2");
    expect(sanitizeName("é$x")).toBe("X");
    expect(sanitizeName("a".repeat(80))).toHaveLength(64);
  });

  it("validates names like the backend", () => {
    expect(nameError("FOO_1")).toBeNull();
    expect(nameError("_X")).toBeNull();
    expect(nameError("")).toMatch(/name/);
    expect(nameError("1A")).toMatch(/digit/);
    expect(nameError("foo")).toMatch(/capital/);
    expect(nameError("PATH")).toMatch(/system/);
    expect(nameError("BRAIN2_TOKEN")).toMatch(/system/);
  });

  it("summarizes the node", () => {
    expect(setVarSummary({})).toBe("Pick a variable name");
    expect(setVarSummary({ name: "FOO", value: "bar" })).toBe("FOO = bar");
    expect(setVarSummary({ name: "FOO", value: "", scope: "run" })).toBe("FOO = (empty) · this run");
    expect(setVarSummary({ name: "FOO", value: "x".repeat(50) })).toBe(`FOO = ${"x".repeat(40)}…`);
  });
});

describe("setVarStepLabel", () => {
  it("describes what the step set", () => {
    expect(setVarStepLabel({ variable: "FOO", scope: "global" })).toBe("set FOO for every terminal");
    expect(setVarStepLabel({ variable: "FOO", scope: "run" })).toBe("set FOO for this run");
    expect(setVarStepLabel({ status: "done" })).toBeNull();
  });
});
