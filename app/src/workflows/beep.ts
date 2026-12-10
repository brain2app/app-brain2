// Beep a sound (do.beep): the inspector's options, the canvas summary and the player of `workflow.notify`
// events. Mirrors backend/brain2/workflows/beep.py: data {sound: chime|alert|system|custom, repeat 1-5, message?,
// vault_id + path for a custom file}. The step only publishes the event; the app plays it:
// built-in sounds are synthesized with WebAudio (no assets), "system" is the OS alert sound (desktop app) and a
// custom file is a vault audio file played with <audio>. When the window is hidden the message also shows as a
// notification. Several windows claim the event first, so it plays once.

export type BeepSound = "chime" | "alert" | "system" | "custom";
export const DEFAULT_SOUND: BeepSound = "chime";
export const MIN_REPEAT = 1;
export const MAX_REPEAT = 5;
export const MAX_MESSAGE = 300;
export const AUDIO_EXTS = ["mp3", "wav", "ogg", "m4a"];

export const SOUNDS: { id: BeepSound; label: string; icon: string; hint: string }[] = [
  { id: "chime", label: "Chime", icon: "notifications", hint: "A soft two-note chime" },
  { id: "alert", label: "Alert", icon: "campaign", hint: "Three short, sharp beeps" },
  { id: "system", label: "System", icon: "computer", hint: "Your computer's alert sound" },
  { id: "custom", label: "Custom file", icon: "audio_file", hint: "An audio file from one of your vaults" },
];

export const soundOf = (d: Record<string, unknown>): BeepSound =>
  SOUNDS.some((s) => s.id === d.sound) ? (d.sound as BeepSound) : DEFAULT_SOUND;

export function repeatOf(d: Record<string, unknown>): number {
  const v = d.repeat;
  if (v === undefined || v === null || v === "" || typeof v === "boolean") return MIN_REPEAT;
  const n = Math.trunc(Number(v));
  return Number.isFinite(n) ? Math.max(MIN_REPEAT, Math.min(MAX_REPEAT, n)) : MIN_REPEAT;
}

export const isAudioPath = (p: string) => AUDIO_EXTS.includes((p.split(".").pop() || "").toLowerCase());

/** Canvas summary: "Chime ×2 · “Build done”", "ding.mp3", "Pick a sound file". */
export function beepSummary(d: Record<string, unknown>): string {
  const sound = soundOf(d);
  const path = typeof d.path === "string" ? d.path : "";
  if (sound === "custom" && (!d.vault_id || !path)) return "Pick a sound file";
  const name = sound === "custom" ? path.split("/").pop() || path : SOUNDS.find((s) => s.id === sound)!.label;
  const times = repeatOf(d);
  const msg = typeof d.message === "string" ? d.message.trim() : "";
  return `${name}${times > 1 ? ` ×${times}` : ""}${msg ? ` · “${msg}”` : ""}`;
}

// ------------------------------------------------------------------ synthesized sounds
export interface Tone {
  /** Seconds from the start of the sound. */
  at: number;
  freq: number;
  dur: number;
  wave: OscillatorType;
  gain: number;
}

/** Seconds between two plays of a repeated sound. */
export const REPEAT_GAP = 0.25;

/** The notes of one built-in sound ("system" in the browser: a short neutral beep). */
export function tonesOf(sound: Exclude<BeepSound, "custom">): Tone[] {
  switch (sound) {
    case "chime":
      return [
        { at: 0, freq: 880, dur: 0.45, wave: "sine", gain: 0.32 },
        { at: 0.16, freq: 1318.5, dur: 0.6, wave: "sine", gain: 0.28 },
      ];
    case "alert":
      return [0, 0.15, 0.3].map((at) => ({ at, freq: 1046.5, dur: 0.09, wave: "square" as OscillatorType, gain: 0.12 }));
    default:
      return [{ at: 0, freq: 660, dur: 0.18, wave: "triangle", gain: 0.3 }];
  }
}

/** Length of one play, in seconds. */
export const lengthOf = (tones: Tone[]) => tones.reduce((m, t) => Math.max(m, t.at + t.dur), 0);

/** Every note of a sound played `repeat` times, one after the other. */
export function scheduleTones(sound: Exclude<BeepSound, "custom">, repeat: number): Tone[] {
  const one = tonesOf(sound);
  const step = lengthOf(one) + REPEAT_GAP;
  const n = Math.max(MIN_REPEAT, Math.min(MAX_REPEAT, Math.trunc(repeat) || 1));
  return Array.from({ length: n }, (_, i) => one.map((t) => ({ ...t, at: t.at + i * step }))).flat();
}

let audioCtx: AudioContext | null = null;
function context(): AudioContext | null {
  const Ctx = (window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext);
  if (!Ctx) return null;
  if (!audioCtx || audioCtx.state === "closed") audioCtx = new Ctx();
  if (audioCtx.state === "suspended") audioCtx.resume().catch(() => undefined);
  return audioCtx;
}

/** Plays a built-in sound with WebAudio; false when audio isn't available. */
export function playTones(sound: Exclude<BeepSound, "custom">, repeat = 1): boolean {
  const ctx = context();
  if (!ctx) return false;
  const t0 = ctx.currentTime + 0.02;
  for (const t of scheduleTones(sound, repeat)) {
    const osc = ctx.createOscillator();
    const amp = ctx.createGain();
    osc.type = t.wave;
    osc.frequency.value = t.freq;
    const start = t0 + t.at;
    amp.gain.setValueAtTime(0.0001, start);
    amp.gain.exponentialRampToValueAtTime(t.gain, start + 0.01);
    amp.gain.exponentialRampToValueAtTime(0.0001, start + t.dur);
    osc.connect(amp).connect(ctx.destination);
    osc.start(start);
    osc.stop(start + t.dur + 0.02);
  }
  return true;
}

/** Plays an audio file `repeat` times in a row; resolves false when it can't be played. */
export function playFile(url: string, repeat = 1): Promise<boolean> {
  return new Promise((resolve) => {
    let left = Math.max(MIN_REPEAT, Math.min(MAX_REPEAT, Math.trunc(repeat) || 1));
    const audio = new Audio(url);
    let started = false;
    const next = () => {
      audio.currentTime = 0;
      audio.play().then(() => {
        if (!started) resolve((started = true));
      }).catch(() => {
        if (!started) resolve(false);
      });
    };
    audio.addEventListener("ended", () => {
      left -= 1;
      if (left > 0) next();
    });
    audio.addEventListener("error", () => {
      if (!started) resolve(false);
    });
    next();
  });
}

// ------------------------------------------------------------------ workflow.notify
export interface NotifyEvent {
  type: "workflow.notify";
  kind: "beep";
  id?: string;
  workflow_id?: string;
  workflow_name?: string;
  node_id?: string;
  run_id?: string | null;
  sound?: string;
  repeat?: number;
  message?: string;
  vault_id?: string;
  path?: string;
}

/** What the player needs from the app (injected, so the dispatch is testable). */
export interface NotifyDeps {
  /** First claim of an event id wins (desktop app: across windows and main). */
  claim: (id: string) => Promise<boolean>;
  tones: (sound: Exclude<BeepSound, "custom">, repeat: number) => boolean;
  file: (vaultId: string, path: string, repeat: number) => Promise<boolean>;
  /** The OS alert sound; undefined outside the desktop app. */
  system?: (repeat: number) => Promise<void> | void;
  /** Shows the message as a notification; undefined when notifications aren't available. */
  notify?: (title: string, body: string) => Promise<unknown> | unknown;
  /** True when the user can't see the window (hidden, minimized or in the background). */
  hidden: () => boolean;
}

/** Plays one `workflow.notify` event: what played, or null when another window already did. */
export async function handleNotify(ev: NotifyEvent, deps: NotifyDeps): Promise<"tones" | "file" | "system" | null> {
  if (ev.type !== "workflow.notify" || ev.kind !== "beep") return null;
  if (ev.id && !(await deps.claim(ev.id).catch(() => true))) return null;
  const repeat = repeatOf(ev as unknown as Record<string, unknown>);
  const sound = soundOf(ev as unknown as Record<string, unknown>);
  let played: "tones" | "file" | "system";
  if (sound === "custom" && ev.vault_id && ev.path) {
    played = (await deps.file(ev.vault_id, ev.path, repeat)) ? "file" : (deps.tones("chime", repeat), "tones");
  } else if (sound === "system" && deps.system) {
    await deps.system(repeat);
    played = "system";
  } else {
    deps.tones(sound === "custom" ? "chime" : sound, repeat);
    played = "tones";
  }
  const msg = (ev.message ?? "").trim();
  if (msg && deps.notify && deps.hidden()) await deps.notify(ev.workflow_name || "BRAIN2", msg);
  return played;
}
