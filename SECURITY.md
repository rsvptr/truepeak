<div align="center">
  <img src="./public/logo.png" alt="TruePeak logo" width="120" />
  <h1>Security</h1>
  <p>How TruePeak handles untrusted input, what protects the app and your data, which risks are accepted on purpose, and how to report a problem.</p>

  <p>
    <a href="https://github.com/rsvptr/truepeak/actions/workflows/ci.yml">
      <img src="https://img.shields.io/github/actions/workflow/status/rsvptr/truepeak/ci.yml?branch=main&style=for-the-badge&logo=githubactions&logoColor=white&label=CI" alt="CI status" />
    </a>
    <img src="https://img.shields.io/badge/Checks-993_+_1813_fuzz-0f9684?style=for-the-badge" alt="993 checks plus 1813 fuzz cases" />
    <img src="https://img.shields.io/badge/ffmpeg.wasm-fingerprint_pinned-654FF0?style=for-the-badge&logo=webassembly&logoColor=white" alt="ffmpeg.wasm pinned by fingerprint" />
  </p>
</div>

> **Note**
>
> TruePeak reads, decodes, and analyzes audio on your machine. It has no audio upload path, no server-side application database, and no account system. Usage telemetry is off unless the operator of a deployment turns it on, and even then it carries no audio or measurements.

Parsers and decode routes are bounded and validated, and the WAV, AIFF, FLAC header, and session file parsers are fuzzed. Pages ship with a strict Content Security Policy and related headers, the ffmpeg.wasm bytes are pinned by fingerprint, and CI checks the main paths on every push to `main` and every pull request. The gaps that remain, such as the age of the pinned FFmpeg core and compressed files that lie about their length, are listed under [accepted risks](#accepted-risks).

## Contents

- [The security model](#the-security-model)
- [What an attacker could try](#what-an-attacker-could-try)
- [How untrusted input is handled](#how-untrusted-input-is-handled)
- [Limits on untrusted input](#limits-on-untrusted-input)
- [Headers the pages ship with](#headers-the-pages-ship-with)
- [What is stored where](#what-is-stored-where)
- [Supply chain](#supply-chain)
- [Continuous verification](#continuous-verification)
- [Check it yourself](#check-it-yourself)
- [Accepted risks](#accepted-risks)
- [Reporting a vulnerability](#reporting-a-vulnerability)

## The security model

Audio processing and result storage happen on your machine. `/` is prerendered at build time and served as a static, cacheable shell with no per-user state, and the server reads no cookie or header from the visitor. No application data passes between users, so a hostile file mostly affects the browser session that opened it.

That browser session is what needs defending. An attacker should not be able to run script in the app's origin, crash or hang the tab, quietly corrupt your stored results, or swap the shipped code for something unreviewed.

## What an attacker could try

Untrusted input reaches TruePeak in three ways, and each has its own validation:

```mermaid
flowchart LR
    A["Audio files (drop or picker)"] --> P["Bounded worker parsers / ffmpeg.wasm"]
    A --> BA["Budgeted browser Web Audio route"]
    B["Session files (.truepeak.json)"] --> SW["Hash + whitelist rebuild in import worker"]
    C["Restored results (IndexedDB)"] --> W["Whitelist rebuild on restore, quarantine on failure"]
    D["URL query + localStorage"] --> E["Enum and shape allowlists"]
    P --> F["Analyzer"]
    BA --> F
    SW --> G["React text rendering"]
    W --> G["React text rendering"]
    E --> G
    F --> G
```

1. Audio files you open or drop: WAV, RF64, AIFF, AIFC, and the compressed formats. These go to hand-written binary parsers, the browser's own decoder, or a locally served copy of ffmpeg.wasm.
2. Session files (`.truepeak.json`) you import, which someone else may have made. The app's own saved results, read back from IndexedDB after a refresh, get the same suspicion.
3. The URL query string and localStorage, which hold workspace state and preferences.

The realistic attacker goals are running script in the app's origin (XSS), denial of service against the tab (hangs, memory exhaustion, crashes), and substituting the shipped code (supply chain).

## How untrusted input is handled

### Audio files

WAV, RF64, AIFF, and AIFC files go to hand-written parsers in a worker. Field reads and allocations are bounded, and incomplete metadata is refused. An RF64 file whose stated data size is larger than the file fails. An AIFC file without its mandatory FVER chunk is refused by the parser and handed to ffmpeg, under the same limits.

A pre-flight inspector reads the same header first, using the same bounded chunk iterator. Before the parser allocates its first `Float32Array`, the worker compares its channel count, bit depth, and frame count with what the inspector found. A header that reads one way during admission and another way during decode therefore fails instead of sizing a buffer.

A compressed file is sized before any decode buffer is allocated, from its header or, when no header check covers it, from a bounded ffprobe run in the decoder worker. That size is the file's own claim. Only FLAC is checked against the file size, so a crafted header can understate it (see [accepted risks](#accepted-risks)). The claimed values must be consistent with each other, and a frame count that falls more than half a frame short of the stated duration is rejected.

Every route has limits on source, decoded, and output bytes, channels, frames, duration, and time, using checked arithmetic. The browser's own decoder can't be capped while it runs, so its output is only checked after it has been allocated.

Both ffmpeg calls carry a fixed list of formats that can hold audio, so a playlist, script, SDP description, image, or subtitle file with an audio name is refused. FFmpeg's output is parsed and compared with the probe before analysis, and rejected if it hit a cap or its metadata is inconsistent.

A compressed file that no probe can describe is searched for Opus markers on the page's main thread, because browsers can return Opus surround channels in the wrong order. The search stops after 8 million candidate bytes and treats the file as Opus, which sends surround audio to the compatibility decoder.

Anything that fails becomes an error on that file's row, and the rest of the batch continues.

### Worker isolation

Parsing, ffmpeg, and analysis run in Web Workers. The browser's decoder runs in the page, because Web Audio is not consistently available in workers. ffmpeg.wasm loads its class worker, core, and wasm only from the app's own origin.

Each active file holds one lane and one generation of its workers. Messages from an older generation are ignored, and a worker restart can't hand the lane to another file. A browser decode that is canceled or runs out of time keeps its lane until it has finished. If that takes more than 10 seconds, the lane is retired, and the abandoned decode can keep its memory until the browser ends it. If a worker can't be started, the ones already created are cleaned up and the affected row is settled.

### Session files

An imported file is hashed and rebuilt in a dedicated worker. Every field the app uses is checked for type and for consistency with the others, capped in length or count, and copied into a fresh object. One malformed row rejects the whole file.

Imported ids are replaced. A file cannot grant itself trusted provenance or forge the SHA-256 that the app associates with its actual source bytes. Imported results stay marked unverified through re-export and recovery.

A row whose result is already in the workspace is skipped. The match uses the id it was first analyzed under plus its measured fingerprint: file name, analysis time, frame count, sample rate, channel count, integrated loudness, true peak, and loudness range. A skipped row never replaces the existing one, so an import cannot change the provenance of a row already there.

### Restored results

Recovery records from IndexedDB go through the same rebuild. The restore reads newest first and stops at the 1,000-record session limit. A damaged record found on the way is moved to a quarantine store. Records beyond the limit stay in place and are reported. The whole restore is one transaction, so a failed move rolls back instead of losing the record. Results that are already in the workspace are skipped.

Clear session empties the quarantine store along with the live one, in the same transaction and under the same ownership rule, so set-aside records cannot pile up without bound.

### Several tabs

Every recovery record names the page that owns it, and another tab may delete, clear, or overwrite it only once that page is gone. Each page holds a Web Lock named after its owner id while it is open, so a hidden, frozen, or duplicated tab keeps its records safe however long it has been idle. When records are left in place because another tab owns them, the app says so instead of reporting that everything was cleared.

Some cases need their own rule:

- A page that enters the back/forward cache releases its lock, so that it stays eligible for that cache, and leaves a timestamp that protects its records for two minutes.
- A tab the browser has discarded to save memory looks the same as a closed one, so another tab can adopt or clear its saved rows.
- Where the browser has no Web Locks (an insecure origin, for example), and for records written by a release without them, a two-minute heartbeat decides instead. A tab that holds no lock keeps that heartbeat fresh.
- If the browser does not say which locks are held, records written under a lock count as belonging to an open tab, so nothing is deleted on a guess.

### Settings and recovery

Target, mode, custom target fields, and decoder preference are validated before storage, and an invalid draft never replaces the last valid target. If localStorage refuses the write, the app shows a persistent warning and stops adding new results to recovery until a later write succeeds. Deletes and Clear session still work. This keeps recovery from silently applying stale settings to new results.

### The URL and localStorage

Workspace state in the query string (the active tab, filters, sort, and so on) is matched against fixed lists of allowed values, and an unknown value falls back to a default. Two params carry an id instead: `job` and `reference`, which hold random session-local ids.

The file search text can repeat a filename, so it is kept in the browser history entry and not in the address, which a reload sends to the server. A link from an older version can still carry it as `search`. The app reads it once and removes it from the address, but the request that opened the link has already sent it.

Preferences read from localStorage are validated the same way. Saved history is bounded in count, string length, dates, and numbers. A damaged entry is left out without losing the others, and entries from older versions are marked when it is unknown whether their readings were valid.

### Rendering and exports

Untrusted strings render through React text interpolation, and the app injects no raw HTML for user data. The single inline script is a fixed snippet that runs before the first paint, sets the theme, and flags a reload into the session screen.

In CSV text fields, an apostrophe neutralizes a formula character at the start of the field and after a semicolon, a tab, or a line break, where some spreadsheets begin a new cell. Fields that hold a comma, a double quote, or a line break are quoted.

Markdown report fields escape headings, links and images, HTML, separators, and line breaks, and they break up bare web addresses, so a hostile filename cannot restructure the report or plant a web link in it. An email address in such a field can still turn into a `mailto:` link in renderers that detect addresses, such as GitHub.

All three export formats label unverified imports prominently. A measurement marked invalid is never presented as a real integrated reading of `-70`, the value the app stores for it internally. Records from before that marking existed are treated as unknown wherever that distinction is available.

## Limits on untrusted input

These are the enforced numbers from the source:

| Input | Limit |
| --- | --- |
| Session file size | 64 MiB. An export that would exceed it fails without creating a file |
| Jobs in one session, one session file, and one restore | 1,000 |
| Timeline points per session file | 500,000 in total. Exports are thinned to fit |
| Short strings (names, labels) in a session file or recovery record | 512 characters |
| Long strings (notes, descriptions) in the same | 2,000 characters |
| Notes and warnings per result | 64 entries |
| Source / decoded / decoder-output bytes per job | Constrained devices: 512 MiB / 256 MiB / 257 MiB. Large tier (devices that report 8 GB or more of memory, or that report no memory but have a fine pointer): 1.5 GiB / 1.5 GiB / 1,537 MiB. Hard ceilings that no caller can raise: 2 GiB / 1.5 GiB / 1,537 MiB |
| Channels / frames / duration / decode time per job | 32 / 200 million / 6 hours / 2 minutes, or 4 minutes on the large tier |
| Memory reserved for all running decodes together | Constrained devices: 1,282 MiB, the most one file can need. Large tier: 8,196 MiB. This is a model of the peak, and it does not hold against crafted files whose header understates their length |
| Folder scan | 2,000 files, 8,000 entries, depth 12, 256 pages per folder, 5 seconds |

The reservation for a file depends on its route. Browser decoding and direct parsing reserve two decoded copies. The compatibility decoder reserves the source plus three decoded-size copies. A file whose size is unknown reserves the maximum, so such files run one at a time, and large ones run alone. Sizes come from PCM WAV and AIFF headers, FLAC STREAMINFO, or the bounded probe.

The 1,000-job limit counts everything already in the session, so a sequence of adds can never push the total past it. Files beyond the remaining room are turned away and reported, and an export over the limit fails. A session file with more than 1,000 results is rejected whole, and one that fits the limit but not the remaining room is added up to the limit, with the rest reported. The 2,000-file folder limit is separate and only bounds the scan of a dropped folder.

## Headers the pages ship with

Every response carries these headers. The Content Security Policy matters most. It blocks every external script, style, and connection origin, which closes the background routes for sending data out (fetch, beacons, WebSocket, images, forms, and frames). It cannot stop a script that is already running in the page from navigating the tab, or opening a window, to an external URL that carries data.

| Header | Value (production) | What it prevents |
| --- | --- | --- |
| `Content-Security-Policy` | `default-src 'self'; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' blob:; media-src 'self' blob:; worker-src 'self' blob:; manifest-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'; upgrade-insecure-requests` | Loading script from anywhere external, and sending data out by fetch, beacon, WebSocket, image, form, or frame. Navigation is not covered |
| `X-Frame-Options` and `frame-ancestors` | `DENY` and `'none'` | Clickjacking inside an iframe |
| `X-Content-Type-Options` | `nosniff` | MIME type confusion |
| `Referrer-Policy` | `strict-origin-when-cross-origin` | Leaking URLs to other sites |
| `Cross-Origin-Opener-Policy` | `same-origin` | Window handle attacks from popups |
| `Permissions-Policy` | Camera, microphone, geolocation, payment, and USB all disabled; the screen wake lock allowed for the app itself | Quiet use of sensitive browser features |
| `Strict-Transport-Security` | `max-age=63072000; includeSubDomains` | Downgrade to plain HTTP on a self-hosted `next start` (Vercel sets its own) |

`script-src` has no `blob:`. The ffmpeg.wasm runtime loads its class worker, core, and wasm from `/vendor/ffmpeg/` on the app's own origin, and workers are admitted by `worker-src`. Production drops `'unsafe-eval'` entirely. `'wasm-unsafe-eval'` is enough for ffmpeg.wasm to compile, and the Playwright suite exercises that exact path against the production build under this policy. Development keeps `'unsafe-eval'` for the bundler's hot reload.

## What is stored where

| Store | What lives there | Cleared by |
| --- | --- | --- |
| Cookie (`truepeak-theme`) | Light or dark, kept for one year, `SameSite=Lax`, `Secure` over HTTPS. Read only in the browser; no route reads it on the server | Switching themes or clearing cookies |
| localStorage | View, analysis, decoder, and parallel-file preferences; a count of files still in progress for each open page, so the next load can report how many were interrupted; a timestamp for a page parked in the back/forward cache; and saved history (off by default, newest 20 valid entries; turning it off does not delete existing summaries) | Clear saved history removes the summaries. A page's in-progress count is removed when no files are pending or once it has been reported. Clearing site data removes everything |
| sessionStorage (`truepeak-live-session-owner`) | A per-tab id that, joined to a nonce held only in memory, marks which tab owns each recovery record and names that tab's Web Lock, so one tab cannot clear or delete a live peer's records | Closing the tab or clearing site data |
| Browser history entry | The file search text, so a reload and Back or Forward keep it | Clearing the search removes it from the current entry. Clearing browsing history removes the rest |
| IndexedDB (`truepeak-live-session`, schema v2) | Completed results for the live session in a `jobs` store, so a refresh does not lose a finished batch, plus a `quarantine` store for malformed recovery records set aside during restore | Removing files, Clear finished, adding a restored file again (a matching new result replaces the old copy), Clear session (which empties both stores, except records another open tab owns), or clearing site data |

If the operator has turned telemetry on, visit and performance data also goes to Vercel Analytics and Speed Insights. It holds no audio, measurements, or session content.

## Supply chain

The largest piece of third-party code the app serves is the ffmpeg.wasm runtime. The build copies it from the installed package only after checking the SHA-256 fingerprint of each of its five assets against values pinned per package and version in [`scripts/prepare-ffmpeg-assets.mjs`](./scripts/prepare-ffmpeg-assets.mjs): two for `@ffmpeg/core` 0.12.9 and three for `@ffmpeg/ffmpeg` 0.12.15. An asset that does not match, or a version with no pinned hashes, stops the build and prints the fingerprints it found, so it never reaches a browser.

The verified files are written to version-stamped paths (`public/vendor/ffmpeg/core/0.12.9/`, `public/vendor/ffmpeg/ffmpeg/0.12.15/`), which `next.config.ts` serves with `Cache-Control: public, max-age=31536000, immutable`, so a cached copy always belongs to the version it was checked against. Upgrading is a deliberate manual step: install, review, run the script with `--print-hashes`, and pin the new values.

`package-lock.json` pins the npm tree. Dependabot proposes routine updates weekly and deliberately excludes `@ffmpeg/core`, because a replacement needs manual review and new hashes.

CI audits the runtime dependencies and fails on a known advisory of high or critical severity. It also audits the full tree, build tooling included, but only as a report, because the lint toolchain periodically carries an advisory whose only published fix is an eslint major that `eslint-config-next` cannot load.

Two things are outside these checks. The audit does not scan for CVEs in the C/C++ code compiled into ffmpeg.wasm, and the optional Vercel telemetry scripts are served at runtime and not pinned by this repository. Both are listed under [accepted risks](#accepted-risks).

## Continuous verification

### The fuzzer

`npm run test:fuzz` runs 1,813 deterministic cases against the WAV, AIFF, FLAC header, and session file parsers. It does not cover the MP3, AAC, Ogg, and MP4 header sniffers in `decoder.worker.ts` or the other scanners in `browser-decode.ts`.

| Cases | Input |
| --- | --- |
| 360 | Mutated WAV files in three encodings (IEEE float 32-bit, PCM 16-bit, and `WAVE_FORMAT_EXTENSIBLE`) |
| 250 | Mutated AIFF files |
| 400 | 200 raw-noise buffers, each through both binary parsers |
| 200 | Mutated FLAC headers and noise, through the parser that runs on the main thread |
| 150 | Mutated session files |
| 451 | 11 WAV and AIFF files, each unmutated and then mutated 40 times, where the pre-flight inspector and the parser have to agree on channel count, bit depth, and frame count. A patched `Float32Array` fails the case if the parser allocates before that |
| 2 | Regressions for a memory bug and a sample-rate bug |

Every case must either parse into sane output or fail with a clean error within one second, with no hangs, unexpected throws, or runaway memory. The seed is fixed, so any failure reproduces exactly on any machine.

### The CI gate

Every push to `main` and every pull request runs two jobs.

- `verify`, on Node 24 and Node 26, installs with `--ignore-scripts`, checks the ffmpeg fingerprints (`npm run prepare:ffmpeg`), and runs `npm run lint`, `npx tsc --noEmit`, `npm run typecheck:scripts`, and the thirteen validation suites (`npm test`).
- `build` runs the production build, asserts that the bundled workers and the versioned ffmpeg assets are in place, runs the 115 Playwright cases in Chromium against `npm run start`, and then runs the two dependency audits.

The full breakdown is in the [README's testing section](./README.md#testing).

## Check it yourself

From a checkout:

```bash
npm install          # runs the ffmpeg fingerprint check as a postinstall step
npm test             # thirteen suites, 2,806 tests: 993 outside the fuzzer, 1,813 fuzz cases
npm run test:fuzz    # just the fuzzer (1,813)
npm run typecheck:scripts                    # type check the validation scripts
node --test scripts/dsp/validate-live-session.mjs   # just the live session suite (57)
node --test scripts/dsp/validate-runtime.mjs        # just the runtime suite (177)
node --test --test-name-pattern="quarantine" scripts/dsp/validate-live-session.mjs   # one case
node scripts/prepare-ffmpeg-assets.mjs --print-hashes   # current ffmpeg fingerprints
npm audit --omit=dev --audit-level=high      # the blocking runtime dependency gate
```

Against the live deployment:

```bash
curl -sI https://true-peak.vercel.app/ | grep -iE "content-security|frame|referrer|permissions|opener|content-type-options"
```

## Accepted risks

- **`'unsafe-inline'` stays in `script-src`.** Next.js App Router starts up with inline scripts, and removing this requires nonce middleware. External script origins and background requests to other origins are still blocked. An injected inline script could still run, and could send data out by navigating the page, so the defence against injection is that untrusted text never reaches the page as markup.
- **`'unsafe-inline'` stays in `style-src`** for styles the framework injects. Style injection without script execution is a minor vector here.
- **The pinned `@ffmpeg/core` 0.12.9 assets are built from FFmpeg n5.1.4, which is in the affected range for [CVE-2024-7272](https://nvd.nist.gov/vuln/detail/CVE-2024-7272) (a libswresample heap overflow) and for the HLS-related CVE-2023-6601, CVE-2023-6602, and CVE-2023-6604.** This risk was reviewed and accepted. Not every FFmpeg fix since n5.1.4 was checked. The three HLS issues need a playlist, which the container list refuses. Exploitability of the libswresample issue against these exact WebAssembly bytes was not demonstrated, and the WASM linear memory and worker isolation confine the blast radius to the tab, not the host. Fingerprint integrity is not a security update, and no patched prebuilt core is available: the next published release, 0.12.10, ships byte-identical core assets. Hash pinning stays in place. Revisit if upstream publishes a patched core or if practical exploitability in WASM builds is shown.
- **Telemetry is off by default, and an operator can opt in to mutable same-origin Analytics and Speed Insights scripts.** They mount only when the build runs on Vercel (`VERCEL=1`) and `NEXT_PUBLIC_ENABLE_TELEMETRY=1` is also set. A default Vercel deployment with that flag unset sends nothing. Both integrations report the page URL, so both first delete its `job`, `reference`, and `search` params, leaving the path and the view settings. The home screen says whether the build collects usage analytics. Deployments with a stricter privacy boundary should leave the flag unset.
- **CI actions use moving major-version tags.** The workflow declares a top-level read-only token permission (`permissions: contents: read`) and disables credential persistence on checkout (`persist-credentials: false`). Pinning the tags to commit SHAs is the remaining hardening step.
- **Crafted compressed files can get past the memory accounting.** A header that states a tiny length gets a tiny reservation, so several such files decode together and each can use far more than it reserved before the check after decoding. The per-file limits still apply. The worst case is a crashed tab: unfinished files are lost, finished results are already saved in IndexedDB, and nothing is disclosed. Accepted because `decodeAudioData()` cannot be capped, and closing the gap would mean counting every format's frames from the stream.
- **Web Audio can allocate decoded output before post-decode validation when the bounded metadata probe fails.** Low-bitrate sources can expand by roughly 200 to 400 times during `decodeAudioData()`. If the probe fails, the file reserves the maximum, so only one such file runs at a time on any device, and the time, cancel, and validation controls still apply. The browser can still allocate beyond that reservation before the check, so this fallback keeps a browser-level allocation-spike risk.
- **The large decode tier allows large per-file memory peaks.** On that tier one file can decode to 1.5 GiB of float32 PCM. The modeled peak for the biggest files is about 3 GiB on the browser and native routes and about 6 GiB on the compatibility route. A compatibility job with 256 MiB or more of decoded PCM runs alone. Known-size jobs on the other two routes do not, but together they stay under the 8,196 MiB cap: two of the biggest fit at once, or three stereo 192 kHz masters of about 13.5 minutes. The reservations model the peak and do not guarantee the browser can supply that memory. Chrome reports at most 8 GB of device memory, so the tier cannot tell an 8 GB machine from a larger one, and a batch of very large files on a machine near its limit can still exhaust the tab's memory. The per-job hard ceilings still apply.
- **One session holds at most 1,000 jobs.** Intake, recovery restore, session export, and session import share that limit. What does not fit is reported and never dropped silently, but it is not in the session: added files are turned away, imported results over the remaining room are left out, and restored records over the limit stay in storage.
- **Browsers without `navigator.deviceMemory`** (Firefox and Safari) are classified by pointer type alone. A fine pointer gets the large decode tier, the 8,196 MiB aggregate, and a 256 MiB threshold for files that run alone. A coarse pointer gets the conservative tier, a 1,282 MiB aggregate, a 96 MiB threshold, and at most two lanes unless the user picks a fixed number under Parallel files. A desktop with little memory and no memory signal can therefore be given more than it can hold. Per-job hard resource ceilings still apply.
- **The bundled EBU checks are a reference subset, not certification.** They run 21 of the 29 published Tech 3341 and 3342 cases. The rest need the EBU's reference audio or 4x-fs synthesis, and the [README](./README.md#testing) lists them. Treat a pass as regression protection for the documented behaviors, not as an EBU-Mode conformance guarantee.

## Reporting a vulnerability

Please report suspected vulnerabilities privately through [GitHub security advisories](https://github.com/rsvptr/truepeak/security/advisories/new) on this repository, not in a public issue. If you can, include the file or input that triggers the problem. The fuzzer uses a fixed seed, so a reproducing input usually becomes a regression test in the same change that fixes it.
