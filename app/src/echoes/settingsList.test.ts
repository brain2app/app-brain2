import { describe, expect, it } from "vitest";
import type { EchoInfo } from "../lib/echoTypes";
import { apiHost, chatTitle, cliName, echoBadges, echoDetail, echoesTotalsText, sortEchoes } from "./settingsList";

function echo(p: Partial<EchoInfo>): EchoInfo {
  return {
    id: "e1", name: "Echo", kind: "api", model: "gpt-5", purpose: "", personality: "", guidelines: "", has_key: true,
    sort_order: 0, created_at: "", updated_at: "", base_url: "https://api.openai.com/v1", ...p,
  };
}

describe("echo type badges", () => {
  it("shows API model for API echoes", () => {
    const b = echoBadges(echo({}));
    expect(b.map((x) => [x.kind, x.label])).toEqual([["api", "API model"]]);
    expect(b[0].title).toContain("api.openai.com");
  });

  it("shows Terminal CLI plus the CLI for terminal echoes", () => {
    for (const [cli, name] of [["claude", "Claude Code"], ["codex", "Codex"], ["opencode", "OpenCode"]] as const) {
      const b = echoBadges(echo({ kind: "terminal", cli, base_url: undefined }));
      expect(b.map((x) => [x.kind, x.label])).toEqual([["terminal", "Terminal CLI"], ["cli", name]]);
    }
  });

  it("keeps unknown or missing CLIs readable", () => {
    expect(cliName(echo({ kind: "terminal", cli: "aider" as never }))).toBe("aider");
    expect(cliName(echo({ kind: "terminal", cli: undefined }))).toBe("CLI");
  });
});

describe("echo details", () => {
  it("shows model, effort and host for API echoes", () => {
    expect(echoDetail(echo({ effort: "high" }))).toBe("gpt-5 · high effort · api.openai.com");
    expect(echoDetail(echo({ model: "default", base_url: "not a url" }))).toBe("Default model · not a url");
    expect(echoDetail(echo({ base_url: "" }))).toBe("gpt-5");
  });

  it("shows the run folder for terminal echoes", () => {
    expect(echoDetail(echo({ kind: "terminal", cli: "codex", model: "default", cwd: "/work" }))).toBe("Default model · /work");
    expect(echoDetail(echo({ kind: "terminal", cli: "codex", model: "o3", cwd: null }))).toBe("o3 · Home folder");
  });

  it("reads hosts with ports", () => {
    expect(apiHost(echo({ base_url: "http://localhost:11434/v1" }))).toBe("localhost:11434");
  });

  it("explains what Chat does", () => {
    expect(chatTitle(echo({ name: "Ada" }))).toContain("ask it");
    expect(chatTitle(echo({ name: "Ada", kind: "terminal", cli: "claude" }))).toContain("terminal tab");
  });
});

describe("echo list", () => {
  it("sorts by sort_order then name without mutating", () => {
    const list = [echo({ id: "c", name: "c", sort_order: 1 }), echo({ id: "b", name: "B", sort_order: 0 }), echo({ id: "a", name: "a", sort_order: 0 })];
    expect(sortEchoes(list).map((e) => e.id)).toEqual(["a", "b", "c"]);
    expect(list.map((e) => e.id)).toEqual(["c", "b", "a"]);
  });

  it("counts echoes by type", () => {
    expect(echoesTotalsText([echo({})])).toBe("1 echo · 1 API");
    expect(echoesTotalsText([echo({}), echo({ kind: "terminal" }), echo({ kind: "terminal" })])).toBe("3 echoes · 1 API · 2 terminal");
  });
});
