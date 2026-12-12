import path from "node:path";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      "@": path.resolve(import.meta.dirname, "./src"),
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    license: { fileName: "THIRD_PARTY_UI_LICENSES.md" },
    rollupOptions: {
      input: {
        popup: path.resolve(import.meta.dirname, "popup.html"),
        offscreen: path.resolve(import.meta.dirname, "offscreen.html"),
        folder: path.resolve(import.meta.dirname, "folder.html"),
      },
      output: {
        entryFileNames: "assets/[name].js",
        chunkFileNames: "assets/[name]-[hash].js",
        assetFileNames: "assets/[name]-[hash][extname]",
      },
    },
  },
});
