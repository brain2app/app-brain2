import { describe, expect, it } from "vitest";
import {
  conflictChoicesFor, moduleEnabled, moduleSummary, setModuleToggle, suggestedRepo, syncToast,
  type BackupModuleStatus, type BackupSyncResponse,
} from "./backupSyncFormat";

const mod = (p: Partial<BackupModuleStatus> = {}): BackupModuleStatus => ({
  id: "configs", label: "System configs", branch: "brain2-configs/main", available: true, enabled: true,
  state: "never", last_sync: null, last_attempt: null, error: null, pushed: null, imported: null, conflicts: [], workdir: null, ...p,
});
const fmt = (iso: string) => iso.slice(0, 10);

describe("backup sync helpers", () => {
  it("suggests the first vault repository", () => {
    expect(suggestedRepo([{ connections: {} }, { connections: { git: ["file:///r.git"] } }, { connections: { git: ["x"] } }])).toBe("file:///r.git");
    expect(suggestedRepo([])).toBeNull();
  });

  it("treats missing toggles as on", () => {
    expect(moduleEnabled(undefined, "configs")).toBe(true);
    expect(moduleEnabled({ configs: false }, "configs")).toBe(false);
    expect(moduleEnabled({ configs: false }, "echoes")).toBe(true);
    expect(setModuleToggle({ echoes: false }, "configs", false)).toEqual({ echoes: false, configs: false });
    expect(setModuleToggle(null, "configs", true)).toEqual({ configs: true });
  });

  it("summarizes a module's state", () => {
    expect(moduleSummary(mod())).toBe("Never synced");
    expect(moduleSummary(mod({ available: false }))).toMatch(/later version/);
    expect(moduleSummary(mod({ enabled: false }))).toBe("Off · Never synced");
    expect(moduleSummary(mod({ enabled: false, state: "synced", last_sync: "2026-12-08T10:00:00+00:00" }), fmt)).toBe("Off · Synced 2026-12-08");
    expect(moduleSummary(mod({ state: "synced", last_sync: "2026-12-08T10:00:00+00:00", imported: 2 }), fmt)).toBe("Synced 2026-12-08 · 2 changes imported");
    expect(moduleSummary(mod({ state: "synced", last_sync: "2026-12-08T10:00:00+00:00" }), fmt)).toBe("Synced 2026-12-08");
    expect(moduleSummary(mod({ state: "error", error: "\nCould not reach\nmore" }))).toBe("Failed: Could not reach");
    expect(moduleSummary(mod({ state: "conflicts", conflicts: [{ path: "config.json", code: "UU", mine_deleted: false, theirs_deleted: false }] }))).toBe("1 conflict waiting");
    expect(moduleSummary(mod({ state: "aborted" }))).toBe("Sync cancelled");
    // Disconnected: the last result no longer applies (conflicts still wait in the clone).
    expect(moduleSummary(mod({ state: "synced", last_sync: "2026-12-08T10:00:00+00:00" }), fmt, false)).toBe("Not connected");
    expect(moduleSummary(mod({ enabled: false, state: "error", error: "x" }), fmt, false)).toBe("Off · Not connected");
    expect(moduleSummary(mod({ state: "conflicts", conflicts: [] }), fmt, false)).toBe("1 conflict waiting");
  });

  it("builds the toast after a sync", () => {
    const base: BackupSyncResponse = { repo: "r", shared_with: [], modules: [mod()], results: {} };
    expect(syncToast(base).error).toBe(true);
    expect(syncToast({ ...base, results: { configs: { state: "synced", pushed: true, imported: { changed: 1, keys: ["a"] } } } }))
      .toEqual({ text: "System configs: pushed, 1 change imported", error: false });
    expect(syncToast({ ...base, results: { configs: { state: "error", error: "boom" } } })).toEqual({ text: "System configs: boom", error: true });
    expect(syncToast({ ...base, results: { configs: { state: "conflicts" } } }).text).toMatch(/conflicts/);
  });

  it("never offers Keep both for JSON files", () => {
    expect(conflictChoicesFor("config.json")).not.toContain("both");
    expect(conflictChoicesFor("notes.md")).toContain("both");
  });
});
