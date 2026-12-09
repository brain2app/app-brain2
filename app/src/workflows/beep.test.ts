import { describe, expect, it, vi } from "vitest";
import { type NotifyDeps, type NotifyEvent, REPEAT_GAP, beepSummary, handleNotify, isAudioPath, lengthOf, repeatOf, scheduleTones, soundOf, tonesOf } from "./beep";

const ev = (over: Partial<NotifyEvent> = {}): NotifyEvent => ({
  type: "workflow.notify", kind: "beep", id: "e1", workflow_name: "Build", sound: "chime", repeat: 1, message: "", ...over,
});

function deps(over: Partial<NotifyDeps> = {}) {
  const d = {
    claim: vi.fn(async () => true),
    tones: vi.fn(() => true),
    file: vi.fn(async () => true),
    system: vi.fn(async () => undefined),
    notify: vi.fn(async () => true),
    hidden: vi.fn(() => false),
    ...over,
  };
  return d;
}

describe("beep data", () => {
  it("reads sound and repeat with defaults and limits", () => {
    expect(soundOf({})).toBe("chime");
    expect(soundOf({ sound: "trumpet" })).toBe("chime");
    expect(soundOf({ sound: "custom" })).toBe("custom");
    expect(repeatOf({})).toBe(1);
    expect(repeatOf({ repeat: "3" })).toBe(3);
    expect(repeatOf({ repeat: 9 })).toBe(5);
    expect(repeatOf({ repeat: 0 })).toBe(1);
    expect(repeatOf({ repeat: true })).toBe(1);
    expect(repeatOf({ repeat: "x" })).toBe(1);
  });

  it("recognises audio files", () => {
    expect(isAudioPath("Sounds/ding.MP3")).toBe(true);
    expect(isAudioPath("a.wav") && isAudioPath("a.ogg") && isAudioPath("a.m4a")).toBe(true);
    expect(isAudioPath("Notes/todo.md")).toBe(false);
  });

  it("summarises the node", () => {
    expect(beepSummary({})).toBe("Chime");
    expect(beepSummary({ sound: "system", repeat: 2 })).toBe("System ×2");
    expect(beepSummary({ sound: "alert", message: " Done " })).toBe("Alert · “Done”");
    expect(beepSummary({ sound: "custom", vault_id: "v", path: "Sounds/ding.mp3" })).toBe("ding.mp3");
    expect(beepSummary({ sound: "custom", path: "Sounds/ding.mp3" })).toBe("Pick a sound file");
  });
});

describe("synthesized sounds", () => {
  it("has notes for every built-in sound", () => {
    for (const s of ["chime", "alert", "system"] as const) {
      const t = tonesOf(s);
      expect(t.length).toBeGreaterThan(0);
      for (const n of t) expect(n.freq > 0 && n.dur > 0 && n.gain > 0 && n.gain <= 0.5).toBe(true);
    }
    expect(tonesOf("alert")).toHaveLength(3);
  });

  it("repeats one sound after the other, 1 to 5 times", () => {
    const one = tonesOf("chime");
    const step = lengthOf(one) + REPEAT_GAP;
    const three = scheduleTones("chime", 3);
    expect(three).toHaveLength(one.length * 3);
    expect(three[one.length].at).toBeCloseTo(one[0].at + step);
    expect(three[one.length * 2].at).toBeCloseTo(one[0].at + 2 * step);
    expect(scheduleTones("alert", 50)).toHaveLength(15);
    expect(scheduleTones("alert", 0)).toHaveLength(3);
  });
});

describe("workflow.notify dispatch", () => {
  it("plays a built-in sound with WebAudio", async () => {
    const d = deps();
    expect(await handleNotify(ev({ sound: "alert", repeat: 2 }), d)).toBe("tones");
    expect(d.claim).toHaveBeenCalledWith("e1");
    expect(d.tones).toHaveBeenCalledWith("alert", 2);
    expect(d.notify).not.toHaveBeenCalled();
  });

  it("plays nothing when another window claimed the event", async () => {
    const d = deps({ claim: vi.fn(async () => false) });
    expect(await handleNotify(ev(), d)).toBeNull();
    expect(d.tones).not.toHaveBeenCalled();
  });

  it("ignores other events", async () => {
    const d = deps();
    expect(await handleNotify({ ...ev(), kind: "other" } as unknown as NotifyEvent, d)).toBeNull();
    expect(d.claim).not.toHaveBeenCalled();
  });

  it("uses the OS sound for system, and a short beep without the desktop bridge", async () => {
    const d = deps();
    expect(await handleNotify(ev({ sound: "system", repeat: 3 }), d)).toBe("system");
    expect(d.system).toHaveBeenCalledWith(3);
    const web = deps({ system: undefined });
    expect(await handleNotify(ev({ sound: "system" }), web)).toBe("tones");
    expect(web.tones).toHaveBeenCalledWith("system", 1);
  });

  it("plays a custom vault file, and falls back to the chime when it can't", async () => {
    const d = deps();
    expect(await handleNotify(ev({ sound: "custom", vault_id: "v1", path: "Sounds/ding.mp3", repeat: 2 }), d)).toBe("file");
    expect(d.file).toHaveBeenCalledWith("v1", "Sounds/ding.mp3", 2);
    const broken = deps({ file: vi.fn(async () => false) });
    expect(await handleNotify(ev({ sound: "custom", vault_id: "v1", path: "gone.mp3" }), broken)).toBe("tones");
    expect(broken.tones).toHaveBeenCalledWith("chime", 1);
  });

  it("shows the message as a notification only when the window is hidden", async () => {
    const shown = deps();
    await handleNotify(ev({ message: "Build done" }), shown);
    expect(shown.notify).not.toHaveBeenCalled();
    const hidden = deps({ hidden: vi.fn(() => true) });
    await handleNotify(ev({ message: " Build done " }), hidden);
    expect(hidden.notify).toHaveBeenCalledWith("Build", "Build done");
    const noMessage = deps({ hidden: vi.fn(() => true) });
    await handleNotify(ev(), noMessage);
    expect(noMessage.notify).not.toHaveBeenCalled();
  });

  it("still plays when claiming fails", async () => {
    const d = deps({ claim: vi.fn(async () => { throw new Error("ipc"); }) });
    expect(await handleNotify(ev(), d)).toBe("tones");
  });
});
