// The Dock / taskbar icon follows the theme's accent color while BRAIN2 runs.
// Same b² monogram as res/brain2-icon.svg, drawn with macOS icon padding.

export type RGB = [number, number, number];

const hex = ([r, g, b]: RGB) => "#" + [r, g, b].map((v) => Math.round(v).toString(16).padStart(2, "0")).join("");
const mix = (a: RGB, b: RGB, t: number): RGB => [0, 1, 2].map((i) => a[i] + (b[i] - a[i]) * t) as RGB;

/** Relative luminance (WCAG). */
export function luminance([r, g, b]: RGB): number {
  const lin = (v: number) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

/** The icon as SVG: accent background, white "b" (dark on very light accents), a lighter "2". */
export function iconSvg(accent: RGB): string {
  const light = luminance(accent) > 0.5;
  const fg: RGB = light ? [17, 17, 17] : [255, 255, 255];
  const two = mix(accent, fg, 0.7);
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024" width="1024" height="1024">
  <g transform="translate(100 100) scale(1.6055)">
    <rect width="512" height="512" rx="112" fill="${hex(accent)}"/>
    <g fill="none" stroke="${hex(fg)}" stroke-width="56" stroke-linecap="round">
      <line x1="168" y1="136" x2="168" y2="300"/><circle cx="262" cy="300" r="94"/>
    </g>
    <path d="M362 122 C362 92 422 90 422 124 C422 150 384 164 362 192 L426 192" fill="none"
      stroke="${hex(two)}" stroke-width="26" stroke-linecap="round" stroke-linejoin="round"/>
  </g>
</svg>`;
}

/** Any CSS color (hex, rgb, hsl, color-mix…) to RGB, by letting the canvas paint it. */
function toRgb(css: string): RGB | null {
  const c = document.createElement("canvas");
  c.width = c.height = 1;
  const ctx = c.getContext("2d");
  if (!ctx || !css) return null;
  ctx.fillStyle = "#000";
  ctx.fillStyle = css;
  ctx.fillRect(0, 0, 1, 1);
  const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
  return [r, g, b];
}

async function render(svg: string, size = 512): Promise<string> {
  const img = new Image();
  img.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
  await img.decode();
  const c = document.createElement("canvas");
  c.width = c.height = size;
  c.getContext("2d")!.drawImage(img, 0, 0, size, size);
  return c.toDataURL("image/png");
}

let last = "";
let timer: ReturnType<typeof setTimeout> | undefined;

/** Repaint the app icon from the current --accent (debounced; skipped when unchanged). */
export function syncAppIcon() {
  if (typeof window === "undefined" || !window.brain2?.setIcon) return;
  clearTimeout(timer);
  timer = setTimeout(async () => {
    const probe = document.createElement("span");
    probe.style.color = "var(--accent)";
    document.body.appendChild(probe);
    const rgb = toRgb(getComputedStyle(probe).color);
    probe.remove();
    if (!rgb) return;
    const key = hex(rgb);
    if (key === last) return;
    last = key;
    try {
      window.brain2?.setIcon?.(await render(iconSvg(rgb)));
    } catch {
      last = ""; // try again on the next theme change
    }
  }, 150);
}
