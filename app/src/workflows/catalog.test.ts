import { describe, expect, it } from "vitest";
import { CATALOG, CATEGORIES, COMING_SOON, SPEC_ORDER, categoryOf, isWhen, kindOf, nodeTitle, paletteSections, summary } from "./catalog";

// The order the spec gives for each section of the palette (docs/specs/wave4-workflow.md, section 3).
const SPEC = {
  when: ["Run manually", "On schedule", "Always on", "File changed", "Repo changed", "Calendar event", "Message"],
  operator: ["IF", "CASE", "AGGREGATE TEXT", "SET VARIABLE"],
  do: ["Write a doc", "Update a doc", "Ask an echo", "Run in terminal", "Beep a sound", "Open a file"],
};

const labels = (id: string) => paletteSections().find((s) => s.id === id)!.items.map((i) => (i.kind ?? i.soon).label);

describe("node registry", () => {
  it("has the three categories in order: WHEN, OPERATORS, DO", () => {
    expect(CATEGORIES.map((c) => c.id)).toEqual(["when", "operator", "do"]);
    expect(paletteSections().map((s) => s.label.toUpperCase())).toEqual(["WHEN", "OPERATORS", "DO"]);
  });

  it("keeps the spec order inside each section", () => {
    expect(SPEC_ORDER).toEqual(SPEC);
    for (const [id, order] of Object.entries(SPEC)) {
      const present = labels(id);
      // Every palette entry is a spec entry; entries not implemented yet are skipped, the rest keep their relative order.
      for (const l of present) expect(order).toContain(l);
      expect(present).toEqual(order.filter((l) => present.includes(l)));
    }
  });

  it("gives every entry a unique explicit order that matches its spec slot", () => {
    for (const sec of paletteSections()) {
      const orders = sec.items.map((i) => (i.kind ?? i.soon).order);
      expect(new Set(orders).size).toBe(orders.length);
      expect([...orders].sort((a, b) => a - b)).toEqual(orders);
    }
    for (const k of [...CATALOG.filter((k) => !k.legacy), ...COMING_SOON]) {
      expect(k.order).toBe((SPEC_ORDER[k.group].indexOf(k.label) + 1) * 10);
    }
  });

  it("shows the implemented nodes in the palette", () => {
    expect(labels("when")).toEqual(["Run manually", "On schedule", "Always on", "File changed", "Repo changed", "Calendar event", "Message"]);
    expect(labels("do")).toEqual(["Write a doc", "Update a doc", "Ask an echo", "Run in terminal", "Beep a sound", "Open a file"]);
    // Update a doc takes the second DO slot.
    expect(paletteSections()[2].items[1].kind?.type).toBe("doc.update");
    expect(kindOf("doc.update").order).toBe(20);
    // Write a doc takes the first DO slot, its stored type unchanged.
    expect(paletteSections()[2].items[0].kind?.type).toBe("vault.write");
    expect(kindOf("vault.write").order).toBe(10);
    expect(labels("operator")).toEqual(["IF", "CASE", "AGGREGATE TEXT", "SET VARIABLE"]);
    // Run in terminal takes the fourth DO slot with its new type; the older repo.command is legacy.
    expect(paletteSections()[2].items[3].kind?.type).toBe("terminal.run");
    expect(kindOf("terminal.run").order).toBe(40);
    expect(kindOf("repo.command").label).toBe("Run in terminal");
  });

  it("keeps Message as a disabled coming-soon placeholder", () => {
    const msg = paletteSections()[0].items.find((i) => i.soon?.label === "Message");
    expect(msg?.soon?.hint).toMatch(/coming soon/i);
    expect(msg?.kind).toBeUndefined();
  });

  it("flags legacy types and leaves them out of the palette, keeping their stored type strings", () => {
    const legacy = CATALOG.filter((k) => k.legacy).map((k) => k.type);
    expect(legacy.sort()).toEqual(["filter", "repo.command", "trigger.vault"]);
    const offered = paletteSections().flatMap((s) => s.items.map((i) => i.kind?.type)).filter(Boolean);
    for (const t of legacy) expect(offered).not.toContain(t);
    // Every stored type from before wave 4 is still known.
    for (const t of ["trigger.manual", "trigger.schedule", "trigger.vault", "trigger.repo", "trigger.calendar", "agent", "vault.write", "repo.command", "filter"])
      expect(kindOf(t).type).toBe(t);
  });

  it("categorises types and WHEN nodes", () => {
    expect(categoryOf("trigger.vault")).toBe("when");
    expect(categoryOf("filter")).toBe("operator");
    expect(categoryOf("agent")).toBe("do");
    expect(isWhen("trigger.manual")).toBe(true);
    expect(isWhen("repo.command")).toBe(false);
    expect(kindOf("rocket").label).toBe("rocket"); // unknown types still render
  });

  it("uses the node name as the canvas title", () => {
    expect(nodeTitle({ type: "trigger.manual", data: { title: "Morning kick-off" } })).toBe("Morning kick-off");
    expect(nodeTitle({ type: "trigger.manual", data: { title: "  " } })).toBe("Run manually");
    expect(nodeTitle({ type: "agent" })).toBe("Ask an echo");
  });

  it("summarises nodes", () => {
    const names = { vault: () => undefined, repo: () => undefined, echo: () => undefined, calendar: () => undefined };
    expect(summary({ id: "t", type: "trigger.manual", x: 0, y: 0, data: {} }, names)).toBe("Press Run to start");
    // On Schedule: a CRON expression wins over the older every/time fields, which still read as before.
    expect(summary({ id: "s", type: "trigger.schedule", x: 0, y: 0, data: { cron: "0 9 * * 1-5", every: "daily" } }, names)).toBe("Every weekday at 09:00");
    expect(summary({ id: "s", type: "trigger.schedule", x: 0, y: 0, data: { every: "weekdays", time: "07:30" } }, names)).toBe("Every weekday at 07:30");
    expect(summary({ id: "s", type: "trigger.schedule", x: 0, y: 0, data: { every: "daily", time: "09:00" } }, names)).toBe("Every day at 09:00");
    expect(summary({ id: "s", type: "trigger.schedule", x: 0, y: 0, data: { cron: "5,35 * * * *" } }, names)).toBe("CRON 5,35 * * * *");
    expect(summary({ id: "s", type: "trigger.schedule", x: 0, y: 0, data: { cron: "30 8 * * 1-5", clock_id: "tk" } }, { ...names, clock: (id) => (id === "tk" ? "Tokyo" : undefined) }))
      .toBe("Every weekday at 08:30 · Tokyo");
    // Always on: the pause, and the active window with its clock.
    expect(summary({ id: "a", type: "trigger.always", x: 0, y: 0, data: {} }, names)).toBe("1 min between runs");
    expect(summary({ id: "a", type: "trigger.always", x: 0, y: 0, data: { pause_seconds: 5, clock_id: "tk", window: { from: "09:00", to: "18:00", weekdays: [1, 2, 3, 4, 5] } } },
      { ...names, clock: (id) => (id === "tk" ? "Tokyo" : undefined) })).toBe("5 s between runs · 09:00–18:00 weekdays · Tokyo");
    // File changed: the file, the watch time and the vault (the canvas cuts the end).
    expect(summary({ id: "f", type: "trigger.file", x: 0, y: 0, data: {} }, names)).toBe("Pick a file to watch");
    expect(summary({ id: "f", type: "trigger.file", x: 0, y: 0, data: { vault_id: "v1", path: "Inbox/Todo.md", watch_seconds: 5 } },
      { ...names, vault: (id) => (id === "v1" ? "Notes" : undefined) })).toBe("Todo.md · every 5 s · Notes");
    // Repo changed: the repo, the branch and the watch time; a legacy node reads as local on the current branch.
    // IF: one condition in words, or how many and how they combine.
    expect(summary({ id: "i", type: "op.if", x: 0, y: 0, data: { conditions: [{ left: "{{input}}", op: "contains", right: "x" }] } }, names)).toBe("If input contains “x”");
    expect(summary({ id: "i", type: "op.if", x: 0, y: 0, data: { match: "any", conditions: [{ op: "is_empty" }, { op: "gt", right: "3" }] } }, names)).toBe("If any of 2 conditions");
    expect(summary({ id: "i", type: "op.if", x: 0, y: 0, data: {} }, names)).toBe("Add a condition");
    // CASE: how cases are picked and their labels.
    expect(summary({ id: "c", type: "op.case", x: 0, y: 0, data: { match: "first", cases: [{ label: "A", conditions: [] }, { label: "B", conditions: [] }] } }, names))
      .toBe("First of 2: A · B");
    expect(summary({ id: "c", type: "op.case", x: 0, y: 0, data: {} }, names)).toBe("Add a case");
    expect(summary({ id: "r", type: "trigger.repo", x: 0, y: 0, data: {} }, names)).toBe("Pick a repo");
    expect(summary({ id: "r", type: "trigger.repo", x: 0, y: 0, data: { repo_id: "r1" } }, { ...names, repo: (id) => (id === "r1" ? "app" : undefined) }))
      .toBe("app · current branch · every 1 min");
    expect(summary({ id: "r", type: "trigger.repo", x: 0, y: 0, data: { source: "remote", url: "git@github.com:me/app.git", branch: "main", watch_seconds: 30 } }, names))
      .toBe("me/app · main · every 30 s");
    // Beep a sound: the sound, how many times and the message.
    expect(summary({ id: "b", type: "do.beep", x: 0, y: 0, data: {} }, names)).toBe("Chime");
    expect(summary({ id: "b", type: "do.beep", x: 0, y: 0, data: { sound: "alert", repeat: 3, message: "Build done" } }, names)).toBe("Alert ×3 · “Build done”");
    expect(summary({ id: "b", type: "do.beep", x: 0, y: 0, data: { sound: "custom" } }, names)).toBe("Pick a sound file");
    // Open a file: the file (and its vault) and where it opens, or the link's host and path.
    expect(summary({ id: "o", type: "do.open_file", x: 0, y: 0, data: {} }, names)).toBe("Pick a file");
    expect(summary({ id: "o", type: "do.open_file", x: 0, y: 0, data: { vault_id: "v1", path: "Daily/Today.md" } }, names))
      .toBe("Today.md in BRAIN2");
    expect(summary({ id: "o", type: "do.open_file", x: 0, y: 0, data: { target: "url", url: "https://example.com/docs/" } }, names)).toBe("example.com/docs");
  });

  it("gives every palette entry a label, an icon and a small description, and unique types", () => {
    for (const sec of paletteSections())
      for (const it of sec.items) {
        const k = it.kind ?? it.soon;
        expect(k.label.trim()).not.toBe("");
        expect(k.icon.trim()).not.toBe("");
        expect(k.hint.trim()).not.toBe("");
      }
    const types = CATALOG.map((k) => k.type);
    expect(new Set(types).size).toBe(types.length);
  });
});
