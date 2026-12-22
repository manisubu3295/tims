// Development tool: walks through screens in a real Chromium window and saves PNG screenshots.
// Usage: electron scripts/shots.cjs <outDir> <scenario.json>
// Scenario: [{ "name": "login", "url": "/", "width": 1280, "height": 820, "steps": ["js to run", ...], "wait": 400 }]
const { app, BrowserWindow } = require("electron");
const { writeFileSync, readFileSync, mkdirSync } = require("node:fs");
const { join } = require("node:path");

const [outDir, scenarioFile] = process.argv.slice(2).filter((a) => !a.startsWith("--") && !a.endsWith("shots.cjs"));
const ORIGIN = process.env.TIMS_ORIGIN ?? "http://127.0.0.1:55480";
const scenario = JSON.parse(readFileSync(scenarioFile, "utf8"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

app.whenReady().then(async () => {
  mkdirSync(outDir, { recursive: true });
  const win = new BrowserWindow({ width: 1280, height: 820, show: false, webPreferences: { contextIsolation: true, sandbox: true, backgroundThrottling: false } });
  // hidden windows pause animations: switch them off so captures show the end state
  // page errors are printed so a blank capture is never mistaken for a working screen
  win.webContents.on("console-message", (e) => { if (e.level === "error" || e.level === "warning") console.log(`console ${e.level}: ${e.message}`); });
  win.webContents.on("dom-ready",() => win.webContents.insertCSS("*,*::before,*::after{transition:none!important;animation:none!important}"));
  for (const s of scenario) {
    win.setContentSize(s.width ?? 1280, s.height ?? 820);
    if (s.url) { await win.loadURL(ORIGIN + s.url); await sleep(600); }
    for (const js of s.steps ?? []) {
      try {
        if (typeof js === "object" && js.file) {
          // { "file": "C:/path/file.csv", "selector": "#upload-file" }: a page script cannot set a file input; DevTools can
          const dbg = win.webContents.debugger;
          if (!dbg.isAttached()) dbg.attach("1.3");
          const { root } = await dbg.sendCommand("DOM.getDocument");
          const { nodeId } = await dbg.sendCommand("DOM.querySelector", { nodeId: root.nodeId, selector: js.selector ?? "input[type=file]" });
          await dbg.sendCommand("DOM.setFileInputFiles", { nodeId, files: [js.file] });
        } else if (typeof js === "object" && js.sleep) {
          await sleep(js.sleep);
        } else {
          await win.webContents.executeJavaScript(js, true);
        }
      } catch (e) { console.log(`step failed in ${s.name}: ${e.message}`); }
      await sleep(s.stepWait ?? 350);
    }
    await sleep(s.wait ?? 400);
    const img = await win.webContents.capturePage();
    writeFileSync(join(outDir, `${s.name}.png`), img.toPNG());
    console.log("saved", s.name);
  }
  app.quit();
});
