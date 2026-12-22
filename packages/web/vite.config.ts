import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// Everything is bundled: no CDN, no web fonts from the internet.
export default defineConfig({
  plugins: [react()],
  base: "/",
  server: { port: 5173, proxy: { "/api": "http://127.0.0.1:55480" } },
  build: { outDir: "dist", assetsInlineLimit: 0, sourcemap: false, target: "es2023" },
});
