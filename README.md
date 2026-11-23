# Voice Studio

Voice Studio is a browser-based text-to-speech tool for secondary school students. Students type or paste a narration script, choose one of four **British English** voices, and download the result as **WAV** or **MP3** for Audacity, Canva or any video editor.

The speech is generated **on the student's own device** by the open [Kokoro-82M](https://huggingface.co/hexgrad/Kokoro-82M) model (Q8 quantised, about 92 MB), running in the browser. There is no backend, no speech API, no account, no API key and no database. Scripts never leave the browser.

The site is static and deploys to GitHub Pages.

---

## Contents

- [Running it locally](#running-it-locally)
- [Deploying to GitHub Pages](#deploying-to-github-pages)
- [How the model is loaded and cached](#how-the-model-is-loaded-and-cached)
- [Voices](#voices)
- [Bracket cues and their limits](#bracket-cues-and-their-limits)
- [Privacy](#privacy)
- [File formats](#file-formats)
- [Browser support and performance](#browser-support-and-performance)
- [Project structure](#project-structure)
- [Implementation decisions](#implementation-decisions)
- [Attribution and licences](#attribution-and-licences)

---

## Running it locally

You need Node.js 20.19 or newer (22 LTS recommended).

```bash
npm install
npm run dev        # http://localhost:5173 with hot reload
npm test           # unit tests for the cue parser and text chunker
npm run build      # type-check, then production build into dist/
npm run preview    # serve dist/ at http://localhost:4173
```

`npm run dev` and `npm run build` first run `scripts/fetch-model.mjs`, which downloads the model and voice files from Hugging Face (about 94 MB, pinned to a fixed commit) into `public/models/`. That only happens once; the folder is git-ignored. The first time a student generates speech, the browser downloads the model from your site (about 92 MB). After that it loads from the browser's cache.

> `npm install` may warn that the install scripts for `sharp` and `onnxruntime-node` were skipped. Those are Node-only dependencies of Transformers.js that the browser app never uses, so you can ignore the warning. For the same reason, `npm audit` advisories for `sharp` (a native image library) don't affect the deployed site: it's excluded from the browser bundle.

## Deploying to GitHub Pages

1. Push this project to a GitHub repository, on the `main` branch.
2. In the repository, open **Settings → Pages**.
3. Under **Build and deployment → Source**, choose **GitHub Actions**.
4. Push to `main`, or run the **Deploy to GitHub Pages** workflow from the **Actions** tab.
5. The site appears at `https://<username>.github.io/<repository-name>/`.

The workflow (`.github/workflows/deploy.yml`) uses the official `actions/configure-pages`, `actions/upload-pages-artifact` and `actions/deploy-pages` actions. It runs the tests and the production build first.

**Sub-path support.** `vite.config.ts` uses a relative base (`./`), so the built site works under any project URL, and you can rename the repository without changing anything. To use absolute URLs instead, build with `VITE_BASE=/your-repo-name/ npm run build`.

**No special headers needed.** GitHub Pages cannot send the COOP/COEP headers needed for cross-origin isolation, so the app doesn't rely on them. ONNX Runtime runs single-threaded WebAssembly when the page isn't cross-origin isolated, which is the normal case on Pages.

## How the model is loaded and cached

- **Library.** [`kokoro-js`](https://www.npmjs.com/package/kokoro-js) 1.2.1, built on [Transformers.js](https://github.com/huggingface/transformers.js) 3.5.1 and ONNX Runtime Web. These versions are pinned exactly, because the ONNX Runtime WASM binary must match the JavaScript that loads it.
- **Model.** `onnx-community/Kokoro-82M-v1.0-ONNX`, file `onnx/model_quantized.onnx` (Q8, about 92 MB), plus small tokenizer and config files. Each voice is a separate ~0.5 MB file, fetched the first time that voice is used. See [Implementation decisions](#implementation-decisions) for why this is the v1.0 repository.
- **Where files come from.**
  - The app's own HTML, JS, CSS, fonts and the ONNX Runtime WASM binary (about 21 MB, 5 MB compressed) come from your GitHub Pages site. Nothing is loaded from a third-party CDN.
  - Model weights and voice files are also served from your GitHub Pages site (`models/`). The deploy workflow downloads them from Hugging Face at build time and publishes them with the site, so they are **not** committed to this repository, and students' browsers never contact `huggingface.co`.
- **Caching.** Transformers.js stores model files with the browser Cache API (cache name `transformers-cache`). kokoro-js stores voice files in the `kokoro-voices` cache. When a student returns, the app sees the cached model and loads it automatically, without downloading it again.
- **When it downloads again.** If the student clears browsing data or site data, uses a private window, or the browser frees space under storage pressure, the model downloads again. The interface says this. The footer also has a **Remove saved voice model** button that deletes both caches.
- **Web Worker.** Model loading and speech generation run in a dedicated Web Worker (`src/tts.worker.ts`), so the page stays responsive. MP3 encoding runs in its own worker (`src/mp3.worker.ts`).
- **WebGPU vs WebAssembly.** See [Browser support and performance](#browser-support-and-performance).

## Voices

**Main British voices** (always shown). These are the four best-rated British voices in Kokoro:

| Voice    | Kokoro ID     | Kokoro grade | Notes |
| -------- | ------------- | ------------ | ----- |
| Emma     | `bf_emma`     | B- | Female. Trained on the most audio, and usually the clearest. **Default voice.** |
| Isabella | `bf_isabella` | C  | Female. |
| George   | `bm_george`   | C  | Male. |
| Lewis    | `bm_lewis`    | D+ | Male. |

**More British voices** (collapsed section): Fable (`bm_fable`, C), Daniel (`bm_daniel`, D), Alice (`bf_alice`, D) and Lily (`bf_lily`, D). Kokoro trained these on less audio, and the interface says so.

**Mix your own British voice** (collapsed section). Students pick any two British voices and a blend from 10% to 90%. A Kokoro voice is a table of 510 × 256 style numbers, and the mix is the weighted average of the two tables. That's the same voice-blending approach as Kokoro's Python library. The result is a new, consistent voice somewhere between the two. Mixing is limited to British voices, because Kokoro chooses British or American pronunciation from the voice.

**American English voices** (collapsed and clearly labelled): Heart (`af_heart`, A, Kokoro's highest-rated voice) and Bella (`af_bella`, A-). They're for projects that specifically need an American voice. British stays the default.

All British voices use Kokoro's British English (`en-gb`) phonemiser, so words like *vapour*, *colour* and *schedule* are pronounced the British way.

Every voice card, including the mix, has a **preview** button. It generates a short sample at the current speaking speed and also selects that voice.

**No silent substitution.** Voice files are loaded by Voice Studio's own loader (`src/tts.worker.ts`). It checks every download (HTTP status and exact file size) and shares kokoro-js' `kokoro-voices` cache. If a voice can't be downloaded, generation stops with a message naming the voice. The app never swaps in a different voice.

### Pronunciation fixes and tips

Under the script editor, **Pronunciation fixes** lets students list words and how to say them, for example `Siobhan → shi-vawn`. Before speech is generated, every whole-word match, ignoring case, is replaced with the respelling. Only the spoken text changes; the script and the cues stay as written. Each row has a play button to hear the respelling. The list is saved in the browser, with up to 50 entries.

**Tips for natural-sounding narration** explains how punctuation, sentence length, numbers and abbreviations affect Kokoro's delivery.

The **Speaking speed** slider (0.70× to 1.30×) uses Kokoro's real `speed` parameter. Kokoro has no pitch or emotion controls, so the interface doesn't offer them.

## Bracket cues and their limits

Students can add directions in square brackets. Cues are parsed in the browser (`src/cues.ts`) into spoken text and cue events, and are **never read aloud**. No LLM or external service is involved.

| Cue | What actually happens |
| --- | --- |
| `[pause]`, `[pause 1 second]`, `[pause 2.5 seconds]`, `[pause 500ms]` | Silence inserted at that point. Plain `[pause]` lasts 0.8 s; pauses are limited to 0.05–10 s each, with a warning if adjusted. |
| `[slowly]` / `[very slowly]` / `[quickly]` | Speed × 0.82 / × 0.68 / × 1.18. |
| `[whisper]`, `[whispers]` | **Approximation:** volume × 0.42 and speed × 0.9. It isn't a real whisper. |
| `[shout]`, `[shouts]` | **Approximation:** volume × 1.7 with a soft limiter to prevent clipping. It isn't a real shout. |
| `[shouts in an angry voice]` | **Approximation:** volume × 1.8, speed × 1.1. |
| `[angry]` / `[sad]` / `[excited]` | **Approximation:** small changes to speed and volume (× 1.08 and 1.3 / × 0.86 and 0.78 / × 1.14 and 1.18). |
| `[normal]` | Back to the student's normal speed and volume. |

Rules:

- A style cue applies to everything after it **until the next style cue**, even across paragraphs. Pause cues insert silence and don't change the style.
- The final speed is always kept between 0.5× and 1.6×.
- Matching is case-insensitive and tolerant of spacing and punctuation: `[ Pause 2 Seconds. ]` works.
- **Unknown cues** (for example `[laughs]` or `[music]`) are removed from the spoken text and listed as a warning with their line number.
- Stray or unclosed brackets are removed, with a warning.
- Blank lines between paragraphs add a 0.6 s gap, and single line breaks add 0.3 s. Leftover punctuation after a cue (such as `[pause].`) is tidied away.

**Be honest with students:** Kokoro reads text in a neutral narration style. `[angry]`, `[sad]`, `[whisper]` and `[shout]` only change speed and loudness. They do not produce acted emotion or a real whisper. The interface labels these cues as *approximate*.

## Privacy

- Scripts are processed entirely in the browser. They are never uploaded.
- There are no accounts, cookies, analytics, trackers or telemetry. The libraries used send no telemetry from the browser. Transformers.js loads the model only from the site's `models/` folder (`allowRemoteModels = false`).
- Fonts are self-hosted (Fontsource), so there are no Google Fonts requests.
- There are no third-party network requests: everything, including the model and voice files, comes from the GitHub Pages site.
- The draft script, project name, chosen voice or mix, speed, pronunciation fixes and engine setting are saved in `localStorage` in that browser only, so work survives a reload. On a shared computer, students should clear the script when they finish.
- `<meta name="referrer" content="no-referrer">` is set.

## File formats

| Format | Details | Best for |
| --- | --- | --- |
| **WAV** | Standard PCM, 16-bit, **mono**, **44.1 kHz** | Editing in Audacity; highest quality |
| **MP3** | 128 kbps, **mono**, **44.1 kHz**, encoded locally with lamejs | Canva, slides, sharing (about 5× smaller) |

Kokoro generates 24 kHz audio. It's resampled to 44.1 kHz with the browser's `OfflineAudioContext`, with a linear fallback. That's the most widely accepted sample rate, so Canva, Audacity and video editors all take the files without trouble.

Files are named from the **Project name** field. For example, "Water Cycle Project" becomes `water-cycle-project.wav` and `water-cycle-project.mp3`.

OGG isn't offered, because browsers can't reliably produce it on every platform without another large encoder.

## Browser support and performance

- **Works in:** current Chrome, Edge, Firefox and Safari on Windows, macOS, ChromeOS, iPadOS and Android. It needs WebAssembly, Web Workers and the Cache API, and it must be served over HTTPS or from localhost.
- **Engine selection:**
  1. The WebAssembly (processor) engine is always loaded first. It is the reference engine and works everywhere.
  2. If WebGPU is available, the app also loads the model on WebGPU and runs a one-off test on a reference sentence. It switches to WebGPU **only if** the result matches the reference engine (timing within 5%, similar loudness) and is faster.
  3. The result is remembered for that GPU in `localStorage`, so the test runs only once per device.
  - **Why the test exists:** in testing on an Intel Xe laptop, Q8 on WebGPU produced speech about 9–23% longer, at a different level, than Q8 on WebAssembly. It was also no faster. The kokoro-js authors recommend fp32 for WebGPU, but the fp32 model is about 326 MB, so the brief's Q8 requirement takes priority and WebGPU is only used where it checks out.
  - **Compatibility mode** in the footer forces WebAssembly.
- **Speed:** single-threaded WebAssembly on a typical school laptop produced audio at roughly 0.6× real time in testing. One minute of narration takes about 1½–2 minutes to generate, and the full 5,000-character limit (about 5 minutes of speech) could take 8–10 minutes on a slow device. The progress bar counts real completed parts. Students can press **Stop** at any time.
- **Memory:** about 300–500 MB while running. On low-memory tablets, close other tabs.
- **School networks:** because the model is served from the Pages site itself, the app works on networks that block `huggingface.co`. It only needs `*.github.io` to be reachable.

## Project structure

```
index.html              Page markup (accessible, semantic)
src/main.ts             UI controller: editor, voices, progress, playback, export
src/tts.worker.ts       Web Worker: loads Kokoro, chooses engine, loads and mixes voices, synthesises chunks
src/mp3.worker.ts       Web Worker: local MP3 encoding (lamejs)
src/cues.ts             Bracket-cue parser, sentence splitter, chunker, render plan
src/cues.test.ts        Unit tests (Vitest)
src/audio.ts            Trimming, gain, soft limiter, resampling, WAV encoder
src/visuals.ts          Header sound meter and take waveform (canvas)
src/config.ts           Model ID, voices, limits, sample rates
src/messages.ts         Typed worker messages
src/styles.css          Design tokens, layout, light/dark themes
.github/workflows/      GitHub Pages deployment
```

## Implementation decisions

- **Model repository.** The brief named `onnx-community/Kokoro-82M-ONNX`. That repository is the original v0.19 export, and Hugging Face marks it as superseded by `onnx-community/Kokoro-82M-v1.0-ONNX`. Every kokoro-js release from 1.1 onwards hard-codes voice downloads from the **v1.0** repository, so using the v0.19 weights with current kokoro-js would pair a model with voice styles trained for a different model. Voice Studio therefore uses the v1.0 export, which has the same four British voices and the same ~92 MB Q8 file (`model_quantized.onnx`). The ID is a single constant in `src/config.ts`.
- **Script limit: 5,000 characters**, about 5 minutes of speech. That's enough for a typical project narration while keeping generation time reasonable on school laptops. Longer scripts are rejected with a message suggesting splitting them; they are never silently truncated.
- **Chunking.** Kokoro accepts at most 510 phoneme tokens per call, and kokoro-js silently truncates longer input. Text is split at sentence boundaries, keeping abbreviations like "Mr." and decimals like "2.5" together. Sentences are grouped into chunks with a cost budget of 220, where digits and symbols count extra because they expand when spoken. Over-long sentences are split at commas and semicolons, then between words. Chunks are generated in order, trimmed of excess edge silence, joined with short natural gaps, and the requested pauses are inserted.
- **Loudness.** Cue gains are applied per chunk. A soft-knee limiter then protects against clipping, and the peak is capped at −0.3 dBFS. Quiet takes are not boosted, so whispers stay quieter than normal speech.
- **Model download consent.** The ~92 MB download starts only when the student presses **Download voice model**, **Generate narration** or a voice preview. If the model is already cached, it loads automatically on page open.
- **Progress honesty.** Model loading shows a real percentage from the library's byte counts. Speech generation shows "part *n* of *N*" from completed chunks. Audio preparation shows stage labels, and MP3 encoding shows real progress. Where the library gives no numbers, the bar is indeterminate and only the stage label is shown.
- **ONNX Runtime WASM** is emitted by Vite as a hashed asset of the site, instead of the jsDelivr CDN default, so the app depends only on GitHub Pages and Hugging Face.
- **Fonts:** Bricolage Grotesque (display) and Atkinson Hyperlegible (body). Atkinson Hyperlegible was designed by the Braille Institute for legibility. Both are self-hosted.
- **Accessibility:** semantic landmarks and headings, a skip link, labelled controls, radio-group voice selection, visible focus rings, a live status region for loading and generation milestones, a `role="progressbar"` with value text, `role="alert"` errors, full keyboard access (Ctrl/⌘ + Enter generates from the editor), `prefers-reduced-motion` support (the meter becomes static and animations stop), dark mode, forced-colours support, and no autoplay. Audio plays only after the student presses play or preview.

## Attribution and licences

- **Kokoro-82M** by hexgrad. Model weights are Apache 2.0. <https://huggingface.co/hexgrad/Kokoro-82M>
- **ONNX export** by onnx-community. <https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX>
- **kokoro-js** by hexgrad and Xenova. Apache 2.0.
- **Transformers.js** by Hugging Face. Apache 2.0.
- **ONNX Runtime Web** by Microsoft. MIT.
- **phonemizer.js** by Xenova. Apache 2.0. It bundles **eSpeak NG**, which is GPL-3.0.
- **@breezystack/lamejs**, an ESM fork of lamejs (based on LAME). LGPL-3.0.
- **Bricolage Grotesque** (Mathieu Triay) and **Atkinson Hyperlegible** (Braille Institute) are both under the SIL Open Font License 1.1, via Fontsource.

Voice Studio's own source code is released under the Apache License 2.0.
