// Access to the Electron preload bridge, with browser fallbacks for server mode.

interface Bridge {
  /** ``tray``: false on a Linux desktop without a system tray (desktop app only). */
  config: { baseUrl: string; token: string; platform: string; tray?: boolean };
  pickFolder(): Promise<string | null>;
  pickFile?(opts?: { defaultPath?: string; filters?: { name: string; extensions: string[] }[] }): Promise<string | null>;
  openWindow(query: Record<string, string>): Promise<void>;
  reveal(fullPath: string): Promise<void>;
  openPath(fullPath: string): Promise<void>;
  openExternal(url: string): Promise<void>;
  trashItem?(fullPath: string): Promise<void>;
  setIcon?(pngDataUrl: string): void;
  renderPdf?(html: string, options: Record<string, unknown>): Promise<Uint8Array>;
  savePdf?(bytes: Uint8Array, defaultName: string): Promise<string | null>;
  /** Workflow notifications: true for the first window (or main) that claims an event id. */
  claimNotify?(id: string): Promise<boolean>;
  /** The OS alert sound, `repeat` times. */
  systemBeep?(repeat?: number): Promise<void>;
  /** A native notification (silent). */
  showNotification?(title: string, body: string): Promise<boolean>;
  /** Brings this window to the front: shows it (tray), restores it (minimized) and focuses it. */
  focusWindow?(): Promise<void>;
  saveTextFile?(text: string, defaultName: string, filters?: { name: string; extensions: string[] }[]): Promise<string | null>;
  onMenu(cb: (action: string, payload?: string) => void): () => void;
  /** Background mode (Settings → Workflow): mirrored to the main process, which decides what closing does. */
  setBackground?(on: boolean): void;
  /** The user did something (idle auto-sync in the main process, while no window exists). */
  reportActivity?(): void;
  /** The window was shown again after living in the background. */
  onWindowShown?(cb: () => void): () => void;
}

declare global {
  interface Window {
    brain2?: Bridge;
  }
}

export const isElectron = !!window.brain2;
/** Running inside the Android app (Capacitor): BRAIN2 talks to a server the user runs elsewhere. */
export const isNativeMobile = !!(window as unknown as { Capacitor?: { isNativePlatform?: () => boolean } }).Capacitor?.isNativePlatform?.();

const SERVER_KEY = "brain2-server";
export interface SavedServer {
  baseUrl: string;
  token: string;
}

export function savedServer(): SavedServer | null {
  try {
    const raw = localStorage.getItem(SERVER_KEY);
    const data = raw ? (JSON.parse(raw) as SavedServer) : null;
    return data?.baseUrl ? data : null;
  } catch {
    return null;
  }
}

export function saveServer(server: SavedServer | null) {
  try {
    if (server) localStorage.setItem(SERVER_KEY, JSON.stringify(server));
    else localStorage.removeItem(SERVER_KEY);
  } catch {
    /* storage unavailable */
  }
}

function browserConfig(): Bridge["config"] {
  if (isNativeMobile) {
    const server = savedServer();
    return { baseUrl: server?.baseUrl ?? "", token: server?.token ?? "", platform: "android" };
  }
  const params = new URLSearchParams(location.search);
  let token = params.get("token") || "";
  try {
    if (token) sessionStorage.setItem("brain2-token", token);
    else token = sessionStorage.getItem("brain2-token") || "";
  } catch {
    /* storage unavailable */
  }
  const devApi = import.meta.env.VITE_BRAIN2_API as string | undefined;
  return { baseUrl: devApi || location.origin, token, platform: navigator.platform };
}

export const config = window.brain2?.config ?? browserConfig();
export const isMac = /darwin|mac/i.test(config.platform);
export const modKey = isMac ? "⌘" : "Ctrl";

export const bridge = {
  pickFolder: () => window.brain2?.pickFolder() ?? Promise.resolve(null),
  /** OS file dialog (desktop app); null when cancelled or in the browser. */
  pickFile: (opts?: { defaultPath?: string; filters?: { name: string; extensions: string[] }[] }) =>
    window.brain2?.pickFile?.(opts) ?? Promise.resolve(null),
  openWindow(query: Record<string, string>) {
    if (window.brain2) return window.brain2.openWindow(query);
    const url = new URL(location.href);
    Object.entries(query).forEach(([k, v]) => url.searchParams.set(k, v));
    window.open(url.toString(), "_blank");
    return Promise.resolve();
  },
  reveal: (p: string) => window.brain2?.reveal(p) ?? Promise.resolve(),
  openPath: (p: string) => window.brain2?.openPath(p) ?? Promise.resolve(),
  openExternal(url: string) {
    if (window.brain2) return window.brain2.openExternal(url);
    window.open(url, "_blank", "noopener");
    return Promise.resolve();
  },
  onMenu: (cb: (action: string, payload?: string) => void) => window.brain2?.onMenu(cb) ?? (() => {}),
  setBackground: (on: boolean) => window.brain2?.setBackground?.(on),
  onWindowShown: (cb: () => void) => window.brain2?.onWindowShown?.(cb) ?? (() => {}),
};
