// Development tool: makes config/icon.ico from config/logo.svg. Run after changing the logo: electron scripts/icon.cjs
const { app, BrowserWindow } = require("electron");
const { readFileSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const config = join(__dirname, "..", "..", "..", "config"), SIZES = [16, 24, 32, 48, 64, 128, 256];

app.whenReady().then(async () => {
  const svg = readFileSync(join(config, "logo.svg")).toString("base64");
  const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true } });
  await win.loadURL("data:text/html,<body>");
  // each size is drawn from the vector, so small ones stay sharp
  const pngs = await win.webContents.executeJavaScript(`(async()=>{const i=new Image();i.src='data:image/svg+xml;base64,${svg}';await i.decode();
    return ${JSON.stringify(SIZES)}.map(s=>{const c=document.createElement('canvas');c.width=c.height=s;c.getContext('2d').drawImage(i,0,0,s,s);return c.toDataURL('image/png').split(',')[1]})})()`);
  const data = pngs.map((p) => Buffer.from(p, "base64")), head = Buffer.alloc(6 + 16 * data.length);
  head.writeUInt16LE(1, 2); head.writeUInt16LE(data.length, 4);
  let at = head.length;
  data.forEach((d, i) => {
    const e = 6 + 16 * i, s = SIZES[i] % 256;                    // 0 means 256
    head[e] = s; head[e + 1] = s; head.writeUInt16LE(1, e + 4); head.writeUInt16LE(32, e + 6); head.writeUInt32LE(d.length, e + 8); head.writeUInt32LE(at, e + 12);
    at += d.length;
  });
  writeFileSync(join(config, "icon.ico"), Buffer.concat([head, ...data]));
  console.log(`icon.ico: ${at} bytes, ${SIZES.join(", ")} px`);
  app.quit();
}).catch((e) => { console.error(e); app.exit(1); });
