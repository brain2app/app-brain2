import { create } from "zustand";
import { echoApi } from "../lib/api";
import type { EchoInfo } from "../lib/echoTypes";

interface EchoesState {
  echoes: EchoInfo[];
  loaded: boolean;
  /** Why the list could not be loaded (shown instead of a spinner). */
  error: string | null;
  load(): Promise<void>;
}

export const useEchoes = create<EchoesState>((set) => ({
  echoes: [],
  loaded: false,
  error: null,
  async load() {
    try {
      set({ echoes: await echoApi.list(), loaded: true, error: null });
    } catch (e) {
      set({ loaded: true, error: loadError(e) });
      throw e;
    }
  },
}));

/** A load failure in words; a 404 means the backend predates this module (BRAIN2 was updated while open). */
export function loadError(e: unknown): string {
  const status = (e as { status?: number })?.status;
  if (status === 404) return "BRAIN2's background service is older than this window. Quit BRAIN2 and open it again.";
  return e instanceof Error ? e.message : String(e);
}
