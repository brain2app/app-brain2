// How the terminal looks: color scheme, overrides, font, background image and opacity.
import type { ITheme } from "@xterm/xterm";
import type { CSSProperties } from "react";

export interface TerminalLook {
  scheme: string;
  /** Overrides of the scheme ("" = the scheme's own color). */
  foreground: string;
  background: string;
  cursor: string;
  fontFamily: string;
  fontSize: number;
  lineHeight: number;
  /** 0.2–1: how opaque the background color is over the image / app behind it. */
  opacity: number;
  /** A data: URL, or "" for none. */
  backgroundImage: string;
}

export const DEFAULT_TERMINAL_LOOK: TerminalLook = {
  scheme: "brain2",
  foreground: "",
  background: "",
  cursor: "",
  fontFamily: "",
  fontSize: 13,
  lineHeight: 1.15,
  opacity: 1,
  backgroundImage: "",
};

type Scheme = { label: string } & Required<Pick<ITheme, "background" | "foreground">> & ITheme;

const ansi = (c: string[]) => ({
  black: c[0], red: c[1], green: c[2], yellow: c[3], blue: c[4], magenta: c[5], cyan: c[6], white: c[7],
  brightBlack: c[8], brightRed: c[9], brightGreen: c[10], brightYellow: c[11], brightBlue: c[12],
  brightMagenta: c[13], brightCyan: c[14], brightWhite: c[15],
});

export const SCHEMES: Record<string, Scheme> = {
  brain2: { label: "BRAIN2 dark", background: "#161616", foreground: "#d4d4d4", selectionBackground: "rgba(120,160,255,0.35)" },
  "solarized-dark": {
    label: "Solarized dark", background: "#002b36", foreground: "#93a1a1", cursor: "#93a1a1", selectionBackground: "#073642",
    ...ansi(["#073642", "#dc322f", "#859900", "#b58900", "#268bd2", "#d33682", "#2aa198", "#eee8d5",
      "#586e75", "#cb4b16", "#859900", "#b58900", "#268bd2", "#6c71c4", "#2aa198", "#fdf6e3"]),
  },
  "solarized-light": {
    label: "Solarized light", background: "#fdf6e3", foreground: "#586e75", cursor: "#586e75", selectionBackground: "#eee8d5",
    ...ansi(["#073642", "#dc322f", "#859900", "#b58900", "#268bd2", "#d33682", "#2aa198", "#eee8d5",
      "#586e75", "#cb4b16", "#859900", "#b58900", "#268bd2", "#6c71c4", "#2aa198", "#002b36"]),
  },
  dracula: {
    label: "Dracula", background: "#282a36", foreground: "#f8f8f2", cursor: "#f8f8f2", selectionBackground: "#44475a",
    ...ansi(["#21222c", "#ff5555", "#50fa7b", "#f1fa8c", "#bd93f9", "#ff79c6", "#8be9fd", "#f8f8f2",
      "#6272a4", "#ff6e6e", "#69ff94", "#ffffa5", "#d6acff", "#ff92df", "#a4ffff", "#ffffff"]),
  },
  nord: {
    label: "Nord", background: "#2e3440", foreground: "#d8dee9", cursor: "#d8dee9", selectionBackground: "#434c5e",
    ...ansi(["#3b4252", "#bf616a", "#a3be8c", "#ebcb8b", "#81a1c1", "#b48ead", "#88c0d0", "#e5e9f0",
      "#4c566a", "#bf616a", "#a3be8c", "#ebcb8b", "#81a1c1", "#b48ead", "#8fbcbb", "#eceff4"]),
  },
  "one-dark": {
    label: "One Dark", background: "#282c34", foreground: "#abb2bf", cursor: "#528bff", selectionBackground: "#3e4451",
    ...ansi(["#282c34", "#e06c75", "#98c379", "#e5c07b", "#61afef", "#c678dd", "#56b6c2", "#abb2bf",
      "#5c6370", "#e06c75", "#98c379", "#e5c07b", "#61afef", "#c678dd", "#56b6c2", "#ffffff"]),
  },
  gruvbox: {
    label: "Gruvbox dark", background: "#282828", foreground: "#ebdbb2", cursor: "#ebdbb2", selectionBackground: "#504945",
    ...ansi(["#282828", "#cc241d", "#98971a", "#d79921", "#458588", "#b16286", "#689d6a", "#a89984",
      "#928374", "#fb4934", "#b8bb26", "#fabd2f", "#83a598", "#d3869b", "#8ec07c", "#ebdbb2"]),
  },
  light: {
    label: "Light", background: "#ffffff", foreground: "#2b2b2b", cursor: "#2b2b2b", selectionBackground: "rgba(60,120,255,0.25)",
    ...ansi(["#000000", "#c91b00", "#00a600", "#a68b00", "#0451a5", "#bc05bc", "#0598bc", "#555555",
      "#686868", "#e74856", "#16c60c", "#b58900", "#3b78ff", "#b4009e", "#0aa3b5", "#1e1e1e"]),
  },
};

export function lookOf(v: Partial<TerminalLook> | undefined): TerminalLook {
  return { ...DEFAULT_TERMINAL_LOOK, ...(v ?? {}) };
}

function hexToRgba(hex: string, a: number): string {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return hex;
  const n = parseInt(m[1], 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
}

/** The solid background color (no opacity): used for the header and the panel. */
export function solidBackground(look: TerminalLook): string {
  return look.background || (SCHEMES[look.scheme] ?? SCHEMES.brain2).background;
}

export function xtermTheme(look: TerminalLook, accent: string): ITheme {
  const { label: _label, ...s } = SCHEMES[look.scheme] ?? SCHEMES.brain2;
  const bg = solidBackground(look);
  return {
    ...s,
    foreground: look.foreground || s.foreground,
    cursor: look.cursor || s.cursor || accent,
    cursorAccent: bg,
    // Transparent when there is an image or reduced opacity: the panel paints the background.
    background: look.opacity < 1 || look.backgroundImage ? "rgba(0,0,0,0)" : bg,
  };
}

/** The terminal's text color (scheme or override): used for the header text. */
export function foregroundOf(look: TerminalLook): string {
  return look.foreground || (SCHEMES[look.scheme] ?? SCHEMES.brain2).foreground;
}

/** The background color at the chosen opacity (no image): used for the tab bar. */
export function headerBackground(look: TerminalLook): string {
  return hexToRgba(solidBackground(look), look.opacity);
}

/** Panel background layers: the color at `opacity` over the image (or the app behind it). */
export function panelBackground(look: TerminalLook): CSSProperties {
  const color = hexToRgba(solidBackground(look), look.opacity);
  return look.backgroundImage
    ? { backgroundImage: `linear-gradient(${color}, ${color}), url("${look.backgroundImage}")`, backgroundSize: "cover", backgroundPosition: "center" }
    : { background: color };
}

/** Reads an image file into a data: URL, scaled down to at most 1920 px (JPEG) to keep settings small. */
export async function imageToDataUrl(file: File): Promise<string> {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const i = new Image();
      i.onload = () => resolve(i);
      i.onerror = () => reject(new Error("That file is not an image BRAIN2 can read"));
      i.src = url;
    });
    const scale = Math.min(1, 1920 / Math.max(img.width, img.height));
    const c = document.createElement("canvas");
    c.width = Math.round(img.width * scale);
    c.height = Math.round(img.height * scale);
    c.getContext("2d")!.drawImage(img, 0, 0, c.width, c.height);
    return c.toDataURL("image/jpeg", 0.85);
  } finally {
    URL.revokeObjectURL(url);
  }
}
