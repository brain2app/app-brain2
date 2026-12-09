import { describe, expect, it } from "vitest";
import { checkConfigText, exportFileName, serializeConfig, settingLabel } from "./configSyncFormat";

const doc = { format: "brain2-config" as const, version: 1, exported_at: "2026-12-08T10:00:00+00:00", settings: { skin: "minimal" } };

describe("config export / import format", () => {
  it("names the export file after the day", () => {
    expect(exportFileName(new Date(2026, 0, 5, 23, 59))).toBe("brain2-config-2026-01-05.json");
  });

  it("serializes to readable JSON that checks back as valid", () => {
    const text = serializeConfig(doc);
    expect(text.endsWith("\n")).toBe(true);
    expect(text).toContain('\n  "format": "brain2-config"');
    const c = checkConfigText(text);
    expect(c.ok && c.doc.settings).toEqual({ skin: "minimal" });
  });

  it("rejects malformed files", () => {
    const bad = [
      "not json{",
      "[]",
      "null",
      JSON.stringify({ ...doc, format: "other" }),
      JSON.stringify({ ...doc, version: "1" }),
      JSON.stringify({ ...doc, version: 0 }),
      JSON.stringify({ ...doc, settings: [] }),
      JSON.stringify({ format: "brain2-config", version: 1 }),
    ];
    for (const text of bad) expect(checkConfigText(text).ok, text).toBe(false);
    const newer = checkConfigText(JSON.stringify({ ...doc, version: 2 }));
    expect(!newer.ok && newer.error).toMatch(/newer BRAIN2/);
  });

  it("labels settings keys readably", () => {
    expect(settingLabel("customThemes")).toBe("Custom themes");
    expect(settingLabel("connectors.google")).toBe("Google connector");
    expect(settingLabel("showLineNumbers")).toBe("Show line numbers");
    expect(settingLabel("backup.repo")).toBe("Backup repo");
    expect(settingLabel("")).toBe("");
  });
});
