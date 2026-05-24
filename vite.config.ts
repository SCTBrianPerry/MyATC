import { defineConfig } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";
import { fileURLToPath } from "node:url";
import { existsSync, rmSync, renameSync } from "node:fs";

const input = fileURLToPath(new URL("./index.html", import.meta.url));

export default defineConfig({
  base: "./",
  server: {
    proxy: {
      "/api": "http://127.0.0.1:8787",
    },
  },
  plugins: [
    viteSingleFile(),
    {
      name: "myatc-output-name",
      closeBundle() {
        if (existsSync("dist/myatc.html")) rmSync("dist/myatc.html");
        if (existsSync("dist/index.html")) renameSync("dist/index.html", "dist/myatc.html");
      },
    },
  ],
  build: {
    assetsInlineLimit: Number.MAX_SAFE_INTEGER,
    cssCodeSplit: false,
    rollupOptions: {
      input: {
        myatc: input,
      },
      output: {
        inlineDynamicImports: true,
      },
    },
  },
});
