<div align="center">
  <img src="./public/logo.png" alt="TruePeak logo" width="120" />
  <h1>TruePeak</h1>
  <p>A loudness and true peak review tool that analyzes audio in your browser. Load your audio, read the numbers, compare a batch, and export the results. TruePeak has no audio-upload path.</p>

  <p>
    <a href="https://true-peak.vercel.app/">
      <img src="https://img.shields.io/badge/Open_the_live_app-true--peak.vercel.app-0f9684?style=for-the-badge&logo=vercel&logoColor=white" alt="Open the live app" />
    </a>
  </p>

  <p>
    <img src="https://img.shields.io/badge/Next.js-000000?style=for-the-badge&logo=nextdotjs&logoColor=white" alt="Next.js" />
    <img src="https://img.shields.io/badge/React-20232A?style=for-the-badge&logo=react&logoColor=61DAFB" alt="React" />
    <img src="https://img.shields.io/badge/TypeScript-3178C6?style=for-the-badge&logo=typescript&logoColor=white" alt="TypeScript" />
    <img src="https://img.shields.io/badge/Tailwind_CSS-0B1120?style=for-the-badge&logo=tailwindcss&logoColor=38BDF8" alt="Tailwind CSS" />
    <img src="https://img.shields.io/badge/WebAssembly-654FF0?style=for-the-badge&logo=webassembly&logoColor=white" alt="WebAssembly via ffmpeg.wasm" />
    <img src="https://img.shields.io/badge/Deployed_on_Vercel-000000?style=for-the-badge&logo=vercel&logoColor=white" alt="Deployed on Vercel" />
  </p>
</div>

> **Note**
>
> TruePeak is a review tool, not a certified broadcast compliance meter. Use it to check your work, not to sign off a broadcast deliverable. [Limitations](#limitations) lists what it can't do.

TruePeak puts the whole loudness review on one screen: the file list, per-file detail, timeline charts, target checks, and exports. You don't have to move between a meter, a normalization calculator, a file inspector, and a comparison sheet. The measurements follow ITU-R BS.1770 and EBU R128, and are checked against 21 of the 29 published EBU test cases.

Live app: [true-peak.vercel.app](https://true-peak.vercel.app/)

## Contents

- [What it does](#what-it-does)
- [Getting started](#getting-started)
- [Supported files and how they are decoded](#supported-files-and-how-they-are-decoded)
- [Modes and workflows](#modes-and-workflows)
- [Theme](#theme)
- [History and session files](#history-and-session-files)
- [Exports](#exports)
- [Privacy](#privacy)
- [Security](#security)
- [Working with large libraries](#working-with-large-libraries)
- [Limitations](#limitations)
- [Architecture](#architecture)
- [Tech stack](#tech-stack)
- [Scripts](#scripts)
- [Testing](#testing)
- [Deploying to Vercel](#deploying-to-vercel)
- [Project structure](#project-structure)

## What it does

- Integrated LUFS, ungated loudness, and loudness range (LRA)
- Momentary and short-term loudness and true peak over time, on charts you can zoom and move along
- True peak (4x oversampled) and sample peak
- Checks against a delivery preset or your own target, with a suggested gain and the true peak you would get after it
- A Measure only mode that reports the readings with no target attached
- Drag and drop on every screen, including whole folders (they are scanned for supported audio), with batch progress and a rough estimate of the time left
- A Compare tab for a whole batch: ranked cards, a status board, deltas against a reference file, and a comparison table
- File details for each file, with Overview, Timeline, and Technical tabs
- Exports to CSV, JSON, and a Markdown report, and session files you can save and reopen later
- Results that come back after a reload, and an optional saved history that is off by default
- Light and dark themes

Loudness range is built only from complete 3 second short-term windows. A file with fewer than two of them has no valid LRA: the CSV leaves it blank, the JSON has `null`, and the app and the Markdown report say "No valid measurement". A file whose samples are all exactly zero reads as Silence, and is left out of the average peak and the peak spread.

## Getting started

The app is hosted at [true-peak.vercel.app](https://true-peak.vercel.app/), so you can use it without installing anything.

To run it locally you need npm and Node.js 24 or newer (`package.json` declares `engines.node >= 24`). The app itself builds on Node 20+, but the test scripts use Node's native TypeScript support, which needs 24.

```bash
npm install
npm run dev
```

Then open http://localhost:3000. The dev server also accepts http://127.0.0.1:3000.

A postinstall step checks the SHA-256 hash of every ffmpeg asset against the values pinned in `scripts/prepare-ffmpeg-assets.mjs`, then copies them into `public/vendor/ffmpeg`. A hash that doesn't match stops the install.

For a first run, stay in Simple and add a few WAV or AIFF files. Pick Targeted if you want delivery guidance or Measure only if you just want readings, scan the table, then open a file.

## Supported files and how they are decoded

Input formats: WAV, RF64, AIFF, AIFC, MP3, AAC and M4A, FLAC, OGG, Opus, and .weba. TruePeak also accepts any file whose browser-reported MIME type starts with `audio/`, whatever its extension. Sample rates from 8 to 384 kHz are supported.

There are three ways to decode a file:

1. Direct parsing, for WAV, RF64, AIFF, and AIFC files that hold PCM or float audio. This is the fastest path and does no transcoding.
2. The browser's own audio decoder, for compressed formats.
3. A local copy of ffmpeg.wasm, the compatibility decoder, for anything the first two can't read or can't be trusted with.

By default (Auto) TruePeak picks the route. To send compressed files to the compatibility decoder first, set Decode path to Compatibility first under Advanced options on the home screen. It is slower, and worth trying when the browser's readings look wrong.

Some compressed files go to the compatibility decoder even in Auto, because browsers get them wrong:

- Surround files whose channels come back in the wrong order. In Chromium-based browsers such as Chrome and Edge, FLAC, Vorbis, and AAC stay in the browser, except 6.1 AAC. In every other browser only FLAC does.
- Outside Chromium, MP3s that were cut without re-encoding. Firefox adds a burst of noise at the start, which reads as a false peak.
- Outside Chromium, fragmented MP4 files, because Firefox can stop after the first fragment, and MP4 files that the browser plays past their stated end.

Chrome on an iPhone or iPad runs on WebKit, so it counts as "outside Chromium" here.

The Technical tab names the route a file took: Native parser, Browser audio, or FFmpeg (WebAssembly). If no route can read a file, it is marked as failed with a plain message that suggests what to try next, and the rest of the batch keeps going.

### Data Saver and slow connections

The compatibility decoder is a download of about 10 MB (about 31 MB unpacked), fetched the first time a file needs it. If the browser reports Data Saver or a 2G connection, TruePeak says so once and leaves the decoder off until you allow the download under Advanced options. Until then, a file that needs it fails with a message that says how to turn it on, and a compressed file whose own header TruePeak can't read, such as WebM, is decoded at this device's sample rate, with a warning.

### Incomplete files

A file that decodes to less audio than its own header says is marked Incomplete. It keeps its readings, gets no verdict, and counts under Needs attention. The usual cause is a copy or export that was cut off. An edit that leaves the old length in the header, such as a FLAC trimmed without re-encoding, looks the same. Up to a quarter of a second of compressed audio may be missing (more at very low sample rates) before this happens, to allow for codec padding. A cut-off PCM AIFF, RF64, or MP4 with its index at the end can't be read at all, so it fails instead.

Not every cut-off file can be detected. These kinds pass with no warning, because TruePeak can't tell how long they should be:

- raw AAC, and MP3 without a length header
- fragmented MP4
- Ogg and Opus
- AC-3, MP2, and WMA
- WebM with a video track, and WebM or FLAC whose header states no length
- a WAV written as a stream, with no real length in its header

## Modes and workflows

### Targeted and Measure only

Targeted compares the measured loudness with a delivery target. You pick a preset or enter your own loudness target, true peak limit, and tolerance. The app shows how far the file sits from the target, the suggested gain, the projected true peak after that gain, and a verdict: On target, Needs gain, Too loud, or Peak problem. Changing the target updates the verdict on every finished file without measuring it again.

The presets for Apple Podcasts, EBU R128, and ATSC A/85 follow published delivery guidance. The Spotify presets describe how Spotify plays tracks back, which isn't a level you have to deliver at. Streaming standard and HiFi Dynamic are TruePeak's own recommendations and are labelled that way.

Measure only drops the target and reports loudness, peaks, range, and the timeline as measured.

### How the verdict is decided

The verdict judges the true peak you would actually ship:

- Inside the loudness tolerance you ship the file as measured. It reads On target, or Peak problem if the measured peak is over the limit.
- A file that is too quiet reads Needs gain when the full gain keeps the peak within the limit, and Peak problem when it doesn't.
- A file that is too loud reads Too loud when turning it down to the target also brings the peak within the limit, and Peak problem when it doesn't.

This holds under both gain policies. Respect peak limit stops the suggested gain at the limit. Reach loudness target doesn't cap it.

The verdict uses values rounded to 0.01, like the screen and the reports, so it can't disagree with numbers that look equal.

### Simple and Advanced

Simple is the default: drop files in, scan the whole batch in a table, open one file at a time, and export. That covers most reviews. Advanced keeps the same session and adds the Compare and Insights tabs.

In both, the file list has a Needs attention filter. It lists incomplete files and files with no valid integrated reading, and in Targeted also every file whose verdict isn't On target.

### Timeline

Under each timeline chart is a readout row that follows the cursor and also responds to a touch drag. The same readings are in a data table below the charts, with a button to download them as CSV.

### Keyboard and small screens

`Ctrl/Cmd+O` opens the file picker. `/` focuses the file search while the file list is on screen and focus isn't in a text field, a dialog, or the file details below the list.

On a small screen the session actions open in a sheet from the More button. That sheet and the confirmation dialogs each take one browser history entry, so hardware Back closes them without leaving the session.

While files are being analyzed, TruePeak asks the browser to keep the screen awake and to warn you before you leave the page. Not every browser supports both.

## Theme

The toggle sits in the toolbar with the label Theme. On a phone, the session toolbar moves it into the More menu as Toggle color theme. Your choice is stored for a year in the `truepeak-theme` cookie. Without one, the app follows the operating system and falls back to dark. A short script in `app/layout.tsx` applies the theme before the first paint, so the page doesn't flash the wrong colors.

The toggle cross-fades the page where the browser supports view transitions, also with reduced motion on, because nothing moves. In forced-colors mode (Windows high contrast), the selected file, the selected tab, and pressed toggle buttons are marked with system colors. `prefers-contrast: more` gives every divider a stronger color.

## History and session files

TruePeak keeps results in three places, and each has a different job.

### Session recovery

Finished results are saved in this browser's IndexedDB as they complete, and come back after a reload with a Restored badge. The audio doesn't survive a reload, so they are view only. If you add the same file again and it measures the same, the new result takes the restored one's place once it is stored. If a tab closes with files still queued or running, the next one to open says how many have to be added again.

Restored results are judged against the current target, and a result that is already in the session is not restored twice.

If the browser blocks storage or a save fails, a warning stays at the top of the page. If your target and decoder settings can't be saved, TruePeak also stops saving new results for recovery, so a reload can't combine them with old settings. Clear session reports success only once the recovery copies are deleted.

With several tabs open, each tab owns its recovery copies. Every tab restores all of them, but clearing a session or removing a file leaves copies owned by another open tab alone, and a notice says so. Copies left by a closed tab belong to whichever tab restores or clears them.

### Saved history

Saved history is off by default. Turn it on and TruePeak keeps a small summary card for each of your last 20 finished files, in this browser only. It is a quick recall list and can't restore a session. Turning it off stops new summaries but keeps the existing ones until you choose Clear saved history.

### Session files

Export session saves the current results to a versioned `.truepeak.json` file. Open session file loads it again, on this machine or another one. The audio isn't stored, so imported results are view only and always labelled Unverified import. Before you rely on one for delivery, analyze the source audio again.

Summary readings keep full precision. Timeline points are rounded to 0.01 LU or dB and to the millisecond, and long timelines are thinned to a shared budget of 500,000 points. Each point that stays keeps the highest readings around it, and the headline measurements don't change. A full session of 1,000 five-minute files comes to about 14 MB, well under the 64 MiB limit. An export that would exceed the limit fails with a message.

A malformed or inconsistent file is rejected whole. Results that are already in the session are skipped, whether they were analyzed here, restored, or imported earlier. A result counts as the same when both the id it was first analyzed under and its measurements match, so two different files with the same name are both kept.

## Exports

Finished results export to three formats:

- `truepeak-analysis-YYYYMMDD-HHMMSS.csv`
- `truepeak-analysis-YYYYMMDD-HHMMSS.json`
- `truepeak-analysis-YYYYMMDD-HHMMSS.md`

The stamp has one-second resolution, so a second export of the same kind within one second gets a `-2`, `-3`, and so on. Session files (`truepeak-session-YYYYMMDD-HHMMSS.truepeak.json`) and timeline CSVs (`truepeak-timeline-YYYYMMDD-HHMMSS.csv`) follow the same pattern.

All three keep the older names for two verdicts: Too loud is written as Too hot, and Peak problem as Ceiling-limited.

- The CSV neutralizes values that a spreadsheet might treat as a formula, and starts with a UTF-8 byte-order mark so Excel reads accented filenames correctly. Its last column, Warnings, carries each result's warnings, including the incomplete-file message.
- The JSON report has every reading and the timelines at full precision. It shares the 500,000-point budget of the session file: when a session is over it, each entry says so in `timelineDownsampled` and `timelineSourcePoints`. It is indented up to 8 MiB and compact above that. `bitDepth` is `null` when the source's bit depth isn't known, which is usual for lossy formats.
- The Markdown report is a short technical handoff for the next person in the chain. It also lists the files that weren't measured.

## Privacy

Audio, measurements, recovery data, and saved history stay in your browser. TruePeak has no upload API, no accounts, and no server-side database. `/` is built once and served as the same static page to everyone, and the server reads no cookie or header from you. The page address holds view settings and random file ids, but no file names or search text.

Usage analytics are off by default. Vercel Analytics and Speed Insights load only when the build runs on Vercel (`VERCEL=1`) and the operator also sets `NEXT_PUBLIC_ENABLE_TELEMETRY=1`. They then receive visit and performance data, never audio or results. The home screen says which applies to the site you are on.

## Security

Audio files and imported session files go through strict, capped validation, and a fuzzer checks the WAV, AIFF, FLAC header, and session file parsers on every push to `main` and every pull request. Responses carry a tight Content Security Policy and related headers. The ffmpeg.wasm runtime is pinned to known fingerprints at build time, and CI fails when a runtime dependency carries a known advisory of high or critical severity. [SECURITY.md](./SECURITY.md) covers the threat model, the protections, the accepted risks, and how to report a problem.

## Working with large libraries

One session holds at most 1,000 files. That covers every file already in it, so a run of adds, a restore, or an import can't push it past the limit:

- Added files beyond the remaining room are turned away, and a notice that stays until you dismiss it says so.
- A session file with more than 1,000 results is rejected whole. A smaller one is added up to the room that is left, and the notice says how many results didn't fit.
- Recovery restores the newest 1,000 results and leaves any others in storage.

One folder drop considers at most 2,000 files. The scan also stops after 8,000 entries or 5 seconds and skips folders more than 12 levels deep. A notice says when something was left out.

### How long a file can be

That depends on the device. It gets the large tier when the browser reports 8 GB or more of memory (Chrome never reports more than 8). Browsers that don't report memory, such as Safari and Firefox, get it when the main pointer is a mouse or trackpad. Everything else gets the default tier: devices that report less than 8 GB, and touch-first devices that report nothing.

Decoded audio is held as 32-bit float, so the working memory converts to minutes of stereo audio like this:

| | Default tier | Large tier |
| --- | --- | --- |
| Decoded working memory | 256 MiB | 1.5 GiB |
| Source file size | 512 MiB | 1.5 GiB |
| Stereo at 48 kHz | about 11.6 minutes | about 69 minutes |
| Stereo at 96 kHz | about 5.8 minutes | just under 35 minutes |
| Stereo at 192 kHz | about 2.9 minutes | about 17 minutes |
| Decode time limit | 2 minutes | 4 minutes |

More channels shorten the limit in proportion: a 5.1 file gets about a third of the stereo time. No file can have more than 200 million frames, last longer than 6 hours, or have more than 32 channels. When a file is too large or needs too much memory, the error names this device's limit and suggests what to change.

### Several files at once

TruePeak picks how many files to analyze at once from the device's cores and memory, up to six. You can fix it at 1, 2, or 4 under Parallel files in Advanced options. Files whose size in memory can be worked out in advance run side by side as long as they fit. The rest run one at a time, and very large files can run alone.

For unusually heavy libraries, smaller batches and regular session exports are still the safest workflow.

## Limitations

- TruePeak is a review aid. It is tested against reference signals and a subset of the EBU cases, which is not certification or a guarantee of standards conformance. [Testing](#testing) says which cases are missing.
- It has not been tested in Safari itself, on an iPhone or iPad, with a screen reader, or with M4A files from Apple's encoder.
- Each file has to fit the device's memory limit: at 48 kHz stereo, about 11.6 minutes on the default tier and about 69 minutes on the large tier. [Working with large libraries](#working-with-large-libraries) has the full table.
- Compressed formats can read slightly differently from browser to browser.
- A browser's decoder can limit MP3s to 0 dBFS, so an MP3 that goes over can have a higher peak than Auto shows. A warning marks files that reach that limit. For the exact value, use Compatibility first.
- A cut-off file is not always detected. [Incomplete files](#incomplete-files) lists the kinds that pass with no warning.
- In Chromium and Firefox, Auto can measure a chained Ogg Vorbis file (several recordings joined into one) only up to the first join. Compatibility first reads all of it.
- Files below 24 kHz can read too loud, by up to about 0.4 LU at 8 kHz, 0.1 LU at 16 kHz, and less than that at 22.05 kHz, when they have a lot of energy in their top octave. The K-weighting filter is derived again for each sample rate and gets steeper near the top of the band. The app adds a warning to these files. At 44.1 kHz and above the difference is well under 0.01 LU. True peak is not affected.
- Restored results, session files, and saved history hold no audio, so nothing in them can be analyzed again. Files that were still queued or running at a reload have to be added again.
- Recovery depends on the browser's IndexedDB, which the browser can clear. An exported session file is the portable backup.

## Architecture

Everything runs in the browser. You bring files in from your machine, background workers decode and analyze them, and one screen holds the file list, the detail view, the compare state, and the exports.

```mermaid
flowchart LR
    A["Files from your machine"] --> B["Decode pipeline"]
    B --> C["Direct WAV / AIFF parser"]
    B --> D["Browser audio decoder"]
    B --> E["ffmpeg.wasm fallback (local)"]
    C --> F["Analyzer worker"]
    D --> F
    E --> F
    F --> G["Metrics + timeline"]
    G --> H["File list and details"]
    G --> I["Compare and insights"]
    G --> J["CSV / JSON / Markdown exports"]
    G --> K["Optional local history"]
```

Direct parsing, the compatibility decoder, and the analysis run in Web Workers. The browser's decoder runs in the page itself, because Web Audio isn't reliably available in workers, and `decodeAudioData()` can't be interrupted. Canceling such a file shows at once, but its lane stays reserved until the decode has finished. If that takes more than 10 seconds, the lane is retired instead of reused.

Before a file is decoded, the scheduler reserves the memory its route will hold at its peak and keeps the total under a limit for the device. The browser route counts two decoded copies. The compatibility route counts the source plus three. The size comes from the file's own header where that can be read (PCM WAV and AIFF, FLAC, and common compressed formats), and from a short ffprobe run where it can't. A FLAC header that can't account for the file's size isn't trusted. A file whose size stays unknown reserves the maximum, so it can't run beside another one like it.

A decoder fallback that needs a bigger reservation than is free goes back to the queue and retries later. Every decode is also limited by source bytes, decoded bytes, output bytes, channels, frames, duration, and time, and its result is checked before it is analyzed. [SECURITY.md](./SECURITY.md#limits-on-untrusted-input) has the exact numbers and the cases these limits don't cover.

Idle workers shut down shortly after the queue goes quiet.

## Tech stack

| Area | Choice |
| --- | --- |
| Framework | Next.js 16 (App Router) |
| UI | React 19 |
| Styling | Tailwind CSS 4 |
| Charts | uPlot |
| Audio decode | Browser decoder plus `@ffmpeg/ffmpeg` and `@ffmpeg/core` |
| Workers | Web Workers for decode and analysis |
| Icons | Lucide |
| Analytics | Vercel Analytics and Speed Insights, off by default |

## Scripts

| Script | What it does |
| --- | --- |
| `npm run dev` | Start the local dev server |
| `npm run build` | Production build |
| `npm run start` | Run the production build locally |
| `npm run lint` | Run ESLint |
| `npm run typecheck:scripts` | Type check the validation scripts against the app's own types |
| `npm run prepare:ffmpeg` | Verify the pinned ffmpeg hashes and copy the assets into `public/vendor/ffmpeg` (runs on install, dev, and build) |
| `npm test` | Run all thirteen validation suites, listed below |

## Testing

`npm test` runs thirteen suites in `scripts/dsp/` through `node --test`, 2,806 tests in total. Each has a script of its own:

| Script | Tests | What it checks |
| --- | --- | --- |
| `npm run test:dsp` | 148 | Known reference signals, accuracy at 44.1, 88.2, 96, and 192 kHz, channel weighting, and verdicts. The optimized true-peak loop has to match a plain reference loop exactly on 3,008 seeded signals |
| `npm run test:ebu` | 25 | 17 of the 23 EBU Tech 3341 cases and 4 of the 6 Tech 3342 cases, against the readings the standards expect |
| `npm run test:session` | 112 | Session file round trips, rejection of bad files, limits, and import and restore dedupe |
| `npm run test:robustness` | 108 | Malformed and hostile audio files, and unsupported sample rates |
| `npm run test:export` | 144 | CSV, JSON, and Markdown output, escaping, and filenames |
| `npm run test:presets` | 145 | Delivery presets and custom targets |
| `npm run test:live-session` | 57 | Recovery storage: save and clear ordering, several tabs, and quarantine |
| `npm run test:runtime` | 177 | Decode limits, header checks, cancellation, and folder scanning |
| `npm run test:scheduler` | 28 | The real scheduler over fake workers: admission, cancel, and worker faults |
| `npm run test:fuzz` | 1,813 | Seeded fuzz cases over the WAV, AIFF, FLAC header, and session file parsers. [SECURITY.md](./SECURITY.md#continuous-verification) has the breakdown |
| `npm run test:route` | 18 | Workspace URLs normalize to one form |
| `npm run test:job-ui` | 22 | Badges, search, sorting, batch progress, and session statistics |
| `npm run test:render` | 9 | The result components render on the server with the right copy |

The missing EBU cases (Tech 3341 cases 7, 8, and 20 to 23, and Tech 3342 cases 5 and 6) need the EBU's reference audio or signals synthesized at four times the sample rate.

You can run one file directly with `node --test scripts/dsp/validate-runtime.mjs`. To run a single case, put `--test-name-pattern` before the file path: `node --test --test-name-pattern="FLAC" scripts/dsp/validate-runtime.mjs`. The suites run the TypeScript source as it is, through a small loader that maps the `@/` alias and transpiles `.tsx`.

### Browser tests

The Playwright suites in `tests/*.spec.mjs` are separate: 115 cases that run against the production build.

- `compatibility.spec.mjs`: the static shell, the compatibility decoder and its failure message, hardware Back on phones, Data Saver, and the timeline's axis and touch readout
- `core-workflow.spec.mjs`: changing the target, sorting, CSV export, cancel, recovery after a reload, and the security headers
- `incomplete-files.spec.mjs`: a cut-off file is marked Incomplete in the file list, File details, the Needs attention filter, and the CSV
- `motion.spec.mjs`: rows stay in place while a batch finishes, and overlays can be reversed midway
- `recovery-saves.spec.mjs`: every result of a large batch comes back after a reload right at its end
- `running-batch.spec.mjs`: the Advanced file list stays usable while a 300-file batch is measured
- `session-interface.spec.mjs`: where files open, focus, notices, filters and search, and destructive dialogs
- `session-safety.spec.mjs`: recovery across tabs, panels that fail to load, a late Cancel click, and page titles
- `targets-and-details.spec.mjs`: choosing a target, and what File details and the timeline say about it
- `viewport-overflow.spec.mjs`: narrow layouts and long file names

To run them:

```bash
npm run build
node scripts/dsp/make-alaw-test-audio.mjs   # generates two WAV fixtures into public/test-audio/
npx playwright install chromium             # once
npx playwright test --project=chromium      # starts the production server itself
```

CI runs them in Chromium only. They were also run by hand on Windows in Playwright's Firefox and WebKit builds: 111 passed in each, and the four that need Chromium's developer tools were skipped. That WebKit build has no Web Audio, so how Safari decodes compressed audio is untested. WebKit also needs HTTPS, because the Content Security Policy upgrades every request and the production build doesn't load in it over plain `http://`.

## Deploying to Vercel

1. Push the repository to GitHub.
2. Import the project into Vercel.
3. Deploy.

It is a normal Next.js app. It needs no special configuration, environment variables, database, or custom API.

- Set `NEXT_PUBLIC_SITE_URL` if you host a fork somewhere else or want shared links to point at a different domain. Social previews and the canonical URL use it first, then the project's production domain (`VERCEL_PROJECT_PRODUCTION_URL`, which Vercel sets at build time), then the deployment above.
- Set `NEXT_PUBLIC_ENABLE_TELEMETRY=1` if you want analytics. See [Privacy](#privacy).
- `public/vendor/ffmpeg` is generated on install, dev, and build, so it isn't committed. The files sit under version-stamped paths (`core/0.12.9/`, `ffmpeg/0.12.15/`) and are served with `Cache-Control: public, max-age=31536000, immutable`.

## Project structure

```text
truepeak/
├── app/
│   ├── error.tsx             (styled recovery screen for crashes)
│   ├── global-error.tsx      (fallback when the root layout itself fails)
│   ├── globals.css           (theme tokens, motion easing, contrast rules)
│   ├── layout.tsx            (static shell and the pre-paint theme script)
│   ├── manifest.ts
│   ├── not-found.tsx
│   ├── opengraph-image.png   (social preview card)
│   └── page.tsx
├── public/
│   ├── favicon.png
│   ├── icon-maskable.png
│   ├── logo.png
│   ├── logo-96.png           (in-app logo mark)
│   └── vendor/ffmpeg/        (generated, not committed: core/0.12.9, ffmpeg/0.12.15)
├── scripts/
│   ├── prepare-ffmpeg-assets.mjs
│   ├── prune-worker-sources.mjs
│   └── dsp/                  (validation suites, alias loader, fixtures)
├── src/
│   ├── analysis/             (scheduler, job store, run-analysis-job, lane reservations)
│   ├── audio/                (parsers, DSP, targeting, export, decode budgets)
│   ├── components/           (workspace UI, workspace-contexts.tsx)
│   ├── hooks/                (route, intake, settings, queue view, overlay history, exit presence, worker orchestration)
│   ├── lib/                  (workspace-route, session-selectors, job-ui, formatting, preferences, theme-color)
│   ├── session/              (live session store, controller, local persistence)
│   ├── types/
│   └── workers/              (decoder, analyzer, session-import workers)
├── tests/
│   └── *.spec.mjs            (Playwright suites, listed under Testing)
├── eslint.config.mjs
├── next.config.ts
├── package.json
├── playwright.config.mjs
├── postcss.config.mjs
├── tsconfig.json
└── tsconfig.scripts.json
```
