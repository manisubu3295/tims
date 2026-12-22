// PDFs are made by the bundled Chromium, which shapes Tamil letters correctly.
import { BrowserWindow, dialog, ipcMain } from "electron";
import { writeFile } from "node:fs/promises";

const READY_MS = 60_000;

/** Only our own print pages: a plain local path under /print/. */
export function printUrl(origin: string, path: unknown): string | null {
  if (typeof path !== "string" || path.length > 2000) return null;
  let u: URL;
  try { u = new URL(path, origin); } catch { return null; }
  return u.origin === origin && u.pathname.startsWith("/print/") && !u.username ? u.href : null;
}

export async function renderPdf(url: string): Promise<Buffer> {
  const w = new BrowserWindow({ show: false, width: 1100, height: 1500, webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true } });
  try {
    w.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    w.webContents.on("will-navigate", (e) => e.preventDefault());
    const u = new URL(url); u.searchParams.set("noprint", "1");       // the page must not open its own print dialog
    await w.loadURL(u.href);
    const until = Date.now() + READY_MS;
    while (!(await w.webContents.executeJavaScript("document.body.dataset.ready === '1'"))) {
      if (Date.now() > until) throw new Error("print page did not become ready");
      await new Promise((r) => setTimeout(r, 100));
    }
    await w.webContents.executeJavaScript("document.fonts.ready.then(() => true)");
    return await w.webContents.printToPDF({ preferCSSPageSize: true, printBackground: true });
  } finally { w.destroy(); }
}

export function handlePdf(origin: string) {
  ipcMain.handle("tims:save-pdf", async (e, path: unknown, name: unknown) => {
    if (!e.senderFrame || new URL(e.senderFrame.url).origin !== origin) throw new Error("not allowed");
    const url = printUrl(origin, path);
    if (!url) throw new Error("not a print page");
    const parent = BrowserWindow.fromWebContents(e.sender);
    const defaultPath = String(name).replace(/[\\/:*?"<>|\u0000-\u001f]+/g, " ").trim().slice(0, 120) || "report.pdf";
    const o = { defaultPath, filters: [{ name: "PDF", extensions: ["pdf"] }] };
    const r = await (parent ? dialog.showSaveDialog(parent, o) : dialog.showSaveDialog(o));
    if (r.canceled || !r.filePath) return "cancelled";
    await writeFile(r.filePath, await renderPdf(url));
    return "saved";
  });
}
