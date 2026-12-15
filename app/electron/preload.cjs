// Exposes a minimal, explicit bridge to the renderer.
const { contextBridge, ipcRenderer } = require("electron");

const config = ipcRenderer.sendSync("brain2:config");

contextBridge.exposeInMainWorld("brain2", {
  config,
  pickFolder: () => ipcRenderer.invoke("brain2:pick-folder"),
  pickFile: (opts) => ipcRenderer.invoke("brain2:pick-file", opts),
  openWindow: (query) => ipcRenderer.invoke("brain2:open-window", query),
  reveal: (fullPath) => ipcRenderer.invoke("brain2:reveal", fullPath),
  openPath: (fullPath) => ipcRenderer.invoke("brain2:open-path", fullPath),
  openExternal: (url) => ipcRenderer.invoke("brain2:open-external", url),
  trashItem: (fullPath) => ipcRenderer.invoke("brain2:trash", fullPath),
  setIcon: (pngDataUrl) => ipcRenderer.send("brain2:set-icon", pngDataUrl),
  renderPdf: (html, options) => ipcRenderer.invoke("brain2:pdf-render", html, options),
  savePdf: (bytes, defaultName) => ipcRenderer.invoke("brain2:pdf-save", bytes, defaultName),
  claimNotify: (id) => ipcRenderer.invoke("brain2:notify-claim", id),
  systemBeep: (repeat) => ipcRenderer.invoke("brain2:system-beep", repeat),
  showNotification: (title, body) => ipcRenderer.invoke("brain2:show-notification", title, body),
  focusWindow: () => ipcRenderer.invoke("brain2:focus-window"),
  saveTextFile: (text, defaultName, filters) => ipcRenderer.invoke("brain2:save-text", text, defaultName, filters),
  setBackground: (on) => ipcRenderer.send("brain2:background", on === true),
  reportActivity: () => ipcRenderer.send("brain2:activity"),
  onWindowShown: (callback) => {
    const listener = () => callback();
    ipcRenderer.on("brain2:window-shown", listener);
    return () => ipcRenderer.removeListener("brain2:window-shown", listener);
  },
  onMenu: (callback) => {
    const listener = (_event, action, payload) => callback(action, payload);
    ipcRenderer.on("brain2:menu", listener);
    return () => ipcRenderer.removeListener("brain2:menu", listener);
  },
});
