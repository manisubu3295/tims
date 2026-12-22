// The only bridge between the page and the desktop shell: save one of our own print pages as a PDF.
import { contextBridge, ipcRenderer } from "electron";

contextBridge.exposeInMainWorld("timsDesktop", {
  savePdf: (path: string, suggestedName: string): Promise<"saved" | "cancelled"> => ipcRenderer.invoke("tims:save-pdf", String(path), String(suggestedName)),
});
