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
  win.webContents.on("dom-ready", () => win.webContents.insertCSS("*,*::before,*::after{transition:none!important;animation:none!important}"));
  for (const s of scenario) {
    win.setContentSize(s.width ?? 1280, s.height ?? 820);
    if (s.url) { await win.loadURL(ORIGIN + s.url); await sleep(600); }
    for (const js of s.steps ?? []) {
      try { await win.webContents.executeJavaScript(js, true); } catch (e) { console.log(`step failed in ${s.name}: ${e.message}`); }
      await sleep(s.stepWait ?? 350);
    }
    await sleep(s.wait ?? 400);
    const img = await win.webContents.capturePage();
    writeFileSync(join(outDir, `${s.name}.png`), img.toPNG());
    console.log("saved", s.name);
  }
  app.quit();
});
