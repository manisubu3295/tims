// Thin desktop shell: a window onto the local TIMS site. No business logic here.
// Security: context isolation on, sandbox on, Node integration off, only our local address allowed.
import { app, BrowserWindow, session, shell, Menu } from "electron";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { handlePdf } from "./pdf";

const brand = loadJson<{ productName: string; colors: { ink: string } }>(
  [join(process.resourcesPath ?? "", "brand.json"), join(__dirname, "..", "..", "..", "config", "brand.json")],
  { productName: "TIMS", colors: { ink: "#0B1E3F" } });

/** Installed copies write app.json next to the data; development uses the default port. */
const appCfg = loadJson<{ port?: number }>(
  [join(process.env.ProgramData ?? "C:\\ProgramData", "TIMS", "config", "app.json")], {});
const PORT = Number(process.env.TIMS_PORT ?? appCfg.port ?? 55480);
const ORIGIN = `http://127.0.0.1:${PORT}`;

function loadJson<T>(paths: string[], fallback: T): T {
  for (const p of paths) {
    try { if (p && existsSync(p)) return JSON.parse(readFileSync(p, "utf8")) as T; } catch { /* try next */ }
  }
  return fallback;
}

const isOurs = (url: string) => url === ORIGIN || url.startsWith(ORIGIN + "/");

// A plain local page while the background service starts (after a reboot it may take a few seconds).
function waitingPage(message: string, detail = ""): string {
  const html = `<!doctype html><meta charset="utf-8"><title>${brand.productName}</title>
<style>body{font-family:system-ui,sans-serif;color:${brand.colors.ink};margin:0;display:grid;place-items:center;min-height:100vh}
main{max-width:30rem;padding:2rem}p{line-height:1.6}small{color:#5A6478}</style>
<main><p>${message}</p>${detail ? `<small>${detail}</small>` : ""}</main>`;
  return "data:text/html;charset=utf-8," + encodeURIComponent(html);
}

async function serverUp(): Promise<boolean> {
  try { const r = await fetch(`${ORIGIN}/api/v1/health`, { signal: AbortSignal.timeout(1500) }); return r.ok; }
  catch { return false; }
}

async function openWhenReady(win: BrowserWindow) {
  if (await serverUp()) return win.loadURL(ORIGIN + "/");
  await win.loadURL(waitingPage(`${brand.productName} is starting. This usually takes a few seconds.`));
  const started = Date.now();
  while (Date.now() - started < 90_000) {
    await new Promise((r) => setTimeout(r, 1000));
    if (win.isDestroyed()) return;
    if (await serverUp()) return win.loadURL(ORIGIN + "/");
  }
  await win.loadURL(waitingPage(
    `${brand.productName} did not start. Restart the PC. If this keeps happening, contact your support person.`,
    `The ${brand.productName} service did not answer on ${ORIGIN}. Closing this window does not stop attendance reading.`));
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1280, height: 820, minWidth: 360, minHeight: 560, show: false, backgroundColor: "#FFFFFF",
    title: brand.productName, autoHideMenuBar: true,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true,
      devTools: !app.isPackaged, spellcheck: false, preload: join(__dirname, "preload.js") },
  });
  win.once("ready-to-show", () => win.show());
  win.webContents.on("will-navigate", (e, url) => { if (!isOurs(url) && !url.startsWith("data:")) e.preventDefault(); });
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  void openWhenReady(win);
  return win;
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => {
    const w = BrowserWindow.getAllWindows()[0];
    if (w) { if (w.isMinimized()) w.restore(); w.focus(); }
  });
  app.whenReady().then(() => {
    if (app.isPackaged) Menu.setApplicationMenu(null);
    const s = session.defaultSession;
    // No request leaves this PC: everything outside our local address is cancelled.
    s.webRequest.onBeforeRequest((d, cb) => cb({ cancel: !(isOurs(d.url) || d.url.startsWith("data:") || d.url.startsWith("devtools:")) }));
    s.setPermissionRequestHandler((_wc, permission, cb) => cb(permission === "clipboard-sanitized-write"));
    app.on("web-contents-created", (_e, wc) => wc.on("will-attach-webview", (ev) => ev.preventDefault()));
    handlePdf(ORIGIN);
    createWindow();
  });
  app.on("window-all-closed", () => app.quit()); // reading continues in the background service
}
void shell; // external links are never opened
