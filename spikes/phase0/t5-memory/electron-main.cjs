// Thin shell: context isolation on, node integration off, only our local address allowed.
const { app, BrowserWindow, session } = require("electron");
const ORIGIN = "http://127.0.0.1:55480";
const t0 = Date.now();
app.whenReady().then(() => {
  session.defaultSession.webRequest.onBeforeRequest((d, cb) => cb({ cancel: !d.url.startsWith(ORIGIN) && !d.url.startsWith("devtools:") }));
  const w = new BrowserWindow({ width: 1100, height: 720, show: false,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true } });
  w.webContents.on("will-navigate", (e, url) => { if (!url.startsWith(ORIGIN)) e.preventDefault(); });
  w.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  w.once("ready-to-show", () => { w.show(); console.log(`window ready in ${Date.now() - t0} ms`); });
  w.loadURL(ORIGIN + "/");
});
