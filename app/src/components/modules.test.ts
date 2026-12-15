import { describe, expect, it } from "vitest";
import { MODULES, MODULE_SETTINGS, moduleFromQuery, moduleRoute } from "./modules";
import { resolveSettingsSection } from "./settingsSections";

describe("module context menu targets", () => {
  it("every module opens a Settings section that exists", () => {
    for (const m of MODULES) expect(resolveSettingsSection(MODULE_SETTINGS[m.id])).toBe(MODULE_SETTINGS[m.id]);
  });
  it("routes each module to its page, message queues to coming soon", () => {
    expect(moduleRoute("repos")).toEqual({ module: "repos" });
    expect(moduleRoute("workflows")).toEqual({ module: "workflows" });
    expect(moduleRoute("messages")).toEqual({ module: "coming", name: "messages" });
  });
  it("reads only known modules from a window query", () => {
    expect(moduleFromQuery("boards")).toBe("boards");
    expect(moduleFromQuery("nope")).toBeNull();
    expect(moduleFromQuery(null)).toBeNull();
  });
});
