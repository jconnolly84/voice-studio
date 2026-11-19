import { defineConfig } from "vite";

// GitHub Pages serves project sites from https://<user>.github.io/<repo>/.
// A relative base ("./") makes the built site work from any sub-path, so the
// repository can be renamed without changing config. Set VITE_BASE to an
// absolute path (e.g. "/voice-studio/") if you prefer explicit URLs.
export default defineConfig({
  base: process.env.VITE_BASE || "./",
  worker: { format: "es" },
  build: {
    target: "es2022",
    // transformers.js + the eSpeak phonemiser are large by nature.
    chunkSizeWarningLimit: 4000,
  },
  optimizeDeps: {
    // transformers.js ships pre-bundled; excluding avoids dev-server re-bundling issues with its WASM loader.
    exclude: ["@huggingface/transformers", "kokoro-js", "onnxruntime-web"],
  },
});
