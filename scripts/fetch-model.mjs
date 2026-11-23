// Downloads the Kokoro model and voice files from Hugging Face into
// public/models/, so Vite publishes them with the site and the browser loads
// them from GitHub Pages instead of huggingface.co (which some school networks
// block). Runs automatically before `npm run dev` and `npm run build`.
//
// Files that are already present are skipped, so this only downloads once.
import { mkdir, rename, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const MODEL_ID = "onnx-community/Kokoro-82M-v1.0-ONNX";
// Pinned commit, so a change on Hugging Face can't silently change the site.
const REVISION = "1939ad2a8e416c0acfeecc08a694d14ef25f2231";

// Keep in step with VOICES in src/config.ts.
const VOICES = ["bf_emma", "bf_isabella", "bm_george", "bm_lewis", "bf_alice", "bf_lily", "bm_daniel", "bm_fable", "af_heart", "af_bella"];

const FILES = [
  "config.json",
  "tokenizer.json",
  "tokenizer_config.json",
  "onnx/model_quantized.onnx",
  ...VOICES.map((v) => `voices/${v}.bin`),
];

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = join(root, "public", "models", MODEL_ID);

async function exists(path) {
  try {
    return (await stat(path)).size > 0;
  } catch {
    return false;
  }
}

let downloaded = 0;
for (const file of FILES) {
  const dest = join(outDir, file);
  if (await exists(dest)) continue;
  const url = `https://huggingface.co/${MODEL_ID}/resolve/${REVISION}/${file}`;
  process.stdout.write(`Downloading ${file}… `);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Couldn't download ${url} (HTTP ${res.status})`);
  const buf = Buffer.from(await res.arrayBuffer());
  const expected = Number(res.headers.get("content-length"));
  if (expected && buf.length !== expected) throw new Error(`${file} was incomplete (${buf.length} of ${expected} bytes)`);
  await mkdir(dirname(dest), { recursive: true });
  await writeFile(dest + ".part", buf);
  await rename(dest + ".part", dest);
  console.log(`${(buf.length / 1e6).toFixed(1)} MB`);
  downloaded++;
}
console.log(downloaded ? `Model files saved in public/models/.` : `Model files already in public/models/.`);
