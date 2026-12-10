// Renders the background-mode tray icons to app/build/tray/:
//   - macOS menu bar template (from res/brain2-tray-template.svg, black on transparent):
//     brain2-trayTemplate.png (18x18) and brain2-trayTemplate@2x.png (36x36);
//   - Windows notification area (from res/brain2-icon.svg, the color icon): brain2-tray.ico (16-64 px, PNG entries);
//   - Linux tray / AppIndicator (same color icon): brain2-tray.png (32x32) and brain2-tray@2x.png (64x64).
// Run with Electron (it rasterises the SVGs): cd app && npx electron ../scripts/make-tray-icons.cjs
"use strict";
const { app, BrowserWindow } = require("electron");
const fs = require("node:fs");
const path = require("node:path");
const { buildIco } = require("./ico.cjs");

const ROOT = path.resolve(__dirname, "..");
const OUT = path.join(ROOT, "app", "build", "tray");
const TEMPLATE_SVG = path.join(ROOT, "res", "brain2-tray-template.svg");
const COLOR_SVG = path.join(ROOT, "res", "brain2-icon.svg");
const TEMPLATE_PNGS = { "brain2-trayTemplate.png": 18, "brain2-trayTemplate@2x.png": 36 };
const LINUX_PNGS = { "brain2-tray.png": 32, "brain2-tray@2x.png": 64 };
// Windows asks for 16 px at 100 % scaling, 20 / 24 / 32 / 40 / 48 at 125-300 %.
const ICO_SIZES = [16, 20, 24, 32, 40, 48, 64];

async function render(win, svgFile, size) {
  const svg = Buffer.from(fs.readFileSync(svgFile, "utf8")).toString("base64");
  const dataUrl = await win.webContents.executeJavaScript(`new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const c = document.createElement("canvas");
      c.width = c.height = ${size};
      const g = c.getContext("2d");
      g.imageSmoothingQuality = "high";
      g.drawImage(img, 0, 0, ${size}, ${size});
      resolve(c.toDataURL("image/png"));
    };
    img.onerror = reject;
    img.src = "data:image/svg+xml;base64,${svg}";
  })`);
  return Buffer.from(dataUrl.split(",")[1], "base64");
}

function write(name, bytes, note) {
  fs.writeFileSync(path.join(OUT, name), bytes);
  console.log(`wrote ${path.join(OUT, name)} (${note})`);
}

app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, webPreferences: { offscreen: true } });
  await win.loadURL("data:text/html,<html><body></body></html>");
  fs.mkdirSync(OUT, { recursive: true });
  for (const [name, size] of Object.entries(TEMPLATE_PNGS)) write(name, await render(win, TEMPLATE_SVG, size), `${size}x${size}`);
  for (const [name, size] of Object.entries(LINUX_PNGS)) write(name, await render(win, COLOR_SVG, size), `${size}x${size}`);
  const entries = [];
  for (const size of ICO_SIZES) entries.push({ size, png: await render(win, COLOR_SVG, size) });
  write("brain2-tray.ico", buildIco(entries), ICO_SIZES.join(", "));
  app.quit();
});
