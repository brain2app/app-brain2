// Pause background workflows (menu bar / tray, Settings → Workflow, Workflow home banner) and the tray's
// "Monitor" item. The backend keeps the state (state.json) and publishes ``workflows.paused`` on every change.
import { useEffect } from "react";
import { create } from "zustand";
import { pauseApi } from "../lib/api";
import type { BrainEvent } from "../lib/types";
import { useApp } from "../store";

interface PauseStore {
  paused: boolean;
  since: string | null;
  loaded: boolean;
  busy: boolean;
  load(): Promise<void>;
  apply(state: { paused: boolean; since?: string | null }): void;
  set(paused: boolean): Promise<void>;
}

export const usePause = create<PauseStore>((set, get) => ({
  paused: false,
  since: null,
  loaded: false,
  busy: false,
  async load() {
    const s = await pauseApi.get();
    get().apply(s);
  },
  apply(s) {
    set({ paused: s.paused === true, since: s.paused ? (s.since ?? null) : null, loaded: true });
  },
  async set(paused) {
    set({ busy: true });
    try {
      get().apply(await pauseApi.set(paused));
    } finally {
      set({ busy: false });
    }
  },
}));

/** App event handler: true when the event was a pause change (then it's handled). */
export function handlePauseEvent(ev: BrainEvent): boolean {
  const e = ev as unknown as { type: string; paused?: unknown; since?: unknown };
  if (e.type !== "workflows.paused") return false;
  usePause.getState().apply({ paused: e.paused === true, since: typeof e.since === "string" ? e.since : null });
  return true;
}

/** "since 14:05" / "since 3 Dec, 14:05" (another day); null when unknown. */
export function sinceText(since: string | null, now: Date = new Date()): string | null {
  if (!since) return null;
  const d = new Date(since);
  if (Number.isNaN(d.getTime())) return null;
  const time = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const sameDay = d.toDateString() === now.toDateString();
  return sameDay ? `since ${time}` : `since ${d.toLocaleDateString([], { day: "numeric", month: "short" })}, ${time}`;
}

/** "Paused since 14:05" / "Paused since 3 Dec, 14:05" (another day) / "Paused". */
export function pausedSinceText(since: string | null, now: Date = new Date()): string {
  const s = sinceText(since, now);
  return s ? `Paused ${s}` : "Paused";
}

/**
 * The hint under Settings → Workflow → "Pause background workflows": when it was paused and, on macOS with
 * background mode ON, that the menu bar icon has the same switch (``tray``: the system tray icon on Windows / Linux).
 * Empty when there is nothing to say.
 */
export function pauseHint(opts: { paused: boolean; since: string | null; menuBar: boolean; tray?: boolean; now?: Date }): string {
  const parts: string[] = [];
  if (opts.paused) parts.push(`${pausedSinceText(opts.since, opts.now)}.`);
  if (opts.menuBar) parts.push("Also in the BRAIN2 menu bar icon.");
  else if (opts.tray) parts.push("Also in the BRAIN2 system tray icon.");
  return parts.join(" ");
}

// ---------------------------------------------------------------------------- Workflow home tab

export const WORKFLOW_TAB_KEY = "brain2.workflow.tab";
/** Window event: the Workflow home switches to the tab in ``detail`` ("workflows" | "monitor"). */
export const WORKFLOW_TAB_EVENT = "brain2:workflow-tab";
export type WorkflowHomeTab = "workflows" | "monitor";

/** Opens Workflow → Monitor (menu bar / tray "Monitor"). */
export function openWorkflowMonitor() {
  localStorage.setItem(WORKFLOW_TAB_KEY, "monitor");
  window.dispatchEvent(new CustomEvent<WorkflowHomeTab>(WORKFLOW_TAB_EVENT, { detail: "monitor" }));
  useApp.getState().navigate({ module: "workflows" });
}

/** Workflow home: follows ``openWorkflowMonitor`` while it is already on screen. */
export function useWorkflowTabEvent(setTab: (t: WorkflowHomeTab) => void) {
  useEffect(() => {
    const on = (e: Event) => {
      const t = (e as CustomEvent<WorkflowHomeTab>).detail;
      if (t === "monitor" || t === "workflows") setTab(t);
    };
    window.addEventListener(WORKFLOW_TAB_EVENT, on);
    return () => window.removeEventListener(WORKFLOW_TAB_EVENT, on);
  }, [setTab]);
}
