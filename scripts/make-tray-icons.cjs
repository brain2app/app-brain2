// Renders the menu bar (tray) template icon from res/brain2-tray-template.svg to app/build/tray/:
// brain2-trayTemplate.png (18x18) and brain2-trayTemplate@2x.png (36x36), black on transparent.
// Run with Electron (it rasterises the SVG): cd app && npx electron ../scripts/make-tray-icons.cjs
"use strict";
const { app, BrowserWindow } = require("electron");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");
const SVG = path.join(ROOT, "res", "brain2-tray-template.svg");
const OUT = path.join(ROOT, "app", "build", "tray");
const SIZES = { "brain2-trayTemplate.png": 18, "brain2-trayTemplate@2x.png": 36 };

app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, webPreferences: { offscreen: true } });
  await win.loadURL("data:text/html,<html><body></body></html>");
  const svg = Buffer.from(fs.readFileSync(SVG, "utf8")).toString("base64");
  fs.mkdirSync(OUT, { recursive: true });
  for (const [name, size] of Object.entries(SIZES)) {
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
    fs.writeFileSync(path.join(OUT, name), Buffer.from(dataUrl.split(",")[1], "base64"));
    console.log(`wrote ${path.join(OUT, name)} (${size}x${size})`);
  }
  app.quit();
});
