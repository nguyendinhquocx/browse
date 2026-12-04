import { build as viteBuild, defineConfig, type Plugin } from "vite"
import { fileURLToPath } from "node:url"

// Content scripts are classic scripts and cannot import modules, so each page script builds on its own as a
// single IIFE next to the main build's output. Vite's lib mode can't emit two IIFE entries in one pass, so the
// macro runner (Task 4, SPEC-2026-12-02) builds in a nested pass from the same config: the outer build finishes
// content.js, then closeBundle builds content-macro.js into the same dist/ without emptying it.

const macroRunnerBuild = (mode: string): Plugin => ({
  name: "opencode-browser-content-macro-runner",
  apply: "build",
  async closeBundle() {
    await viteBuild({
      mode,
      root: fileURLToPath(new URL(".", import.meta.url)),
      configFile: false,
      publicDir: false,
      build: {
        outDir: "dist",
        emptyOutDir: false,
        target: "chrome130",
        minify: mode !== "development",
        sourcemap: mode === "development" ? "inline" : false,
        lib: {
          entry: fileURLToPath(new URL("./src/content/macro-runner.ts", import.meta.url)),
          formats: ["iife"],
          name: "opencodeBrowserMacroRunner",
          fileName: () => "content-macro.js",
        },
      },
    })
  },
})

// [browse-direct-recording] The capture recorder builds the same way: a standalone IIFE the background injects
// into the target tab only after the user presses Ghi — there is no static content_scripts entry for it.
const macroRecorderBuild = (mode: string): Plugin => ({
  name: "opencode-browser-content-macro-recorder",
  apply: "build",
  async closeBundle() {
    await viteBuild({
      mode,
      root: fileURLToPath(new URL(".", import.meta.url)),
      configFile: false,
      publicDir: false,
      build: {
        outDir: "dist",
        emptyOutDir: false,
        target: "chrome130",
        minify: mode !== "development",
        sourcemap: mode === "development" ? "inline" : false,
        lib: {
          entry: fileURLToPath(new URL("./src/content/macro-recorder.ts", import.meta.url)),
          formats: ["iife"],
          name: "opencodeBrowserMacroRecorder",
          fileName: () => "content-recorder.js",
        },
      },
    })
  },
})

export default defineConfig(({ mode }) => ({
  root: fileURLToPath(new URL(".", import.meta.url)),
  publicDir: false,
  plugins: [macroRunnerBuild(mode), macroRecorderBuild(mode)],
  build: {
    outDir: "dist",
    emptyOutDir: false,
    target: "chrome130",
    minify: mode !== "development",
    sourcemap: mode === "development" ? "inline" : false,
    lib: {
      entry: fileURLToPath(new URL("./src/content/page-status.ts", import.meta.url)),
      formats: ["iife"],
      name: "opencodeBrowserPageStatus",
      fileName: () => "content.js",
    },
  },
}))
