# QuickGetfromX

A simple tool to download videos from X (Twitter), in two complementary forms:

- **`QuickGetfromX.user.js`** — Tampermonkey userscript. One click on a video, resumable downloads.
- **`x_dl.py`** — a thin wrapper around yt-dlp. Batch downloads from the command line, and it can merge HLS-only videos.

> Mainland China note: X and `video.twimg.com` are blocked there; a proxy such as Clash is required.

## Why you can't just right-click and save

X's player uses MSE, so `<video src>` is a `blob:` URL — there is no file behind it. The real
addresses live in the page data:

```
legacy.extended_entities.media[].video_info.variants[]
  ├─ { content_type: "video/mp4", bitrate: 10368000, url: "…/vid/avc1/1080x1920/xxx.mp4?tag=29" }
  └─ { content_type: "application/x-mpegURL", url: "…/pl/xxx.m3u8" }
```

So the whole job is: **dig the variants out**, then **get the bytes past CORS onto disk**.

## Features

- Three-stage address resolution, any one succeeding is enough: API interception / syndication endpoint / page HTML regex
- No hard-coded GraphQL field paths, so an X frontend rewrite doesn't kill everything at once
- Files ≥48MB automatically switch to **streaming writes** — constant memory, no crash at 99%
- Resumable downloads via HTTP `Range`; partial files survive an interruption
- Pick a save folder once, then no more dialogs (or surprise C: drive fills)
- **Floating progress pill** when you scroll the downloading video out of view, with a count badge for parallel downloads
- Click the pill for a task list with filename, progress bar, `12.4/48.0MB` and live speed — plus a ✕ to cancel
- Downloads survive in-app navigation: browse away, open another post, come back — the task keeps running and the button picks its progress back up
- Failures show up as a prominent red banner at the top, not a quiet toast at the bottom
- `Alt+Shift+D` network self-check: tells you whether your VPN died or just the CDN is bypassing it

## Getting started

### A. Userscript (recommended)

1. Install [Tampermonkey](https://www.tampermonkey.net/) (Chrome / Edge / Firefox).
2. Open either URL below; Tampermonkey will show its install page:

   ```
   # pinned version — served immediately, no CDN cache delay (recommended)
   https://cdn.jsdelivr.net/gh/wzqLovesPizza/QuickGetfromX@v1.10.1/QuickGetfromX.user.js

   # latest on main — jsDelivr caches this for a few hours
   https://cdn.jsdelivr.net/gh/wzqLovesPizza/QuickGetfromX@main/QuickGetfromX.user.js

   # GitHub Raw (requires raw.githubusercontent.com to be reachable)
   https://raw.githubusercontent.com/wzqLovesPizza/QuickGetfromX/main/QuickGetfromX.user.js
   ```

   A tag reference is immutable, so jsDelivr doesn't hold it behind the `@main` cache —
   that's the quickest way to pick up a new version.

   Manual alternative: Tampermonkey dashboard → Add new script → clear the template →
   paste the contents of [`QuickGetfromX.user.js`](QuickGetfromX.user.js) → `Ctrl+S`.
3. Open `x.com` and reload.

A round `⬇` appears in the top-left corner of every video:

| Action | Result |
|---|---|
| Click | Download the highest-bitrate mp4 |
| `Shift` + click | Copy the direct URL only (for `curl -C -`) |
| `Alt+Shift+D` | Open the network self-check panel (save-folder settings live here too) |
| Long-press (touch) | Open the same panel — phones have no Shift/Alt keys |

Inside that panel: re-run the self-check, copy a diagnostic report, copy the last mp4 link,
clear the cache, and choose the save folder.

### While a download is running

If you scroll the video away, a floating pill stays at the top-left showing the percentage
(an average, if several are running); when more than one off-screen download is active, a small
badge on its corner shows the count. Scroll back and the pill disappears — the button in the video
takes over again. If a download finishes while you're elsewhere, you get a short "downloaded" toast.

**Click the pill** and it expands into a task list — every active download with its filename,
a progress bar, how much has arrived, and the current speed:

```
┌──────────────────────────────────────┐
│ 1. user_2128…mp4   62%   ✕           │
│ ███████████████░░░░░░░░░░░           │
│ 23.4/48.0MB · 3.2MB/s                │
│ 2. user_2129…mp4   18%   ✕           │
│ ████░░░░░░░░░░░░░░░░░░░░░░           │
│ 4.1/22.0MB · 1.1MB/s                 │
└──────────────────────────────────────┘
```

- **✕ cancels** that download. A resumed (Range) download keeps whatever already landed on
  disk, so cancelling at 90% isn't a total loss — click again to continue.
- Speed is an EMA over ~0.5s samples, so it doesn't flicker with every chunk.
- Click the pill again (or anywhere else) to collapse. The list stays visible even when all the
  videos are back on screen, so it works as a proper task monitor.

**Why it pauses at 100%.** `createWritable()` uses a temp-file + commit model: bytes go into a
browser-managed scratch area, and `close()` copies the whole thing into the real file and syncs
metadata. That final step is pure disk I/O proportional to file size, so a 500MB video can sit
silently for several seconds (worse on phone storage or an SD card, where MediaStore also rescans).
It's not a hang — since v1.10.1 the button and the list say **writing to disk** instead of showing
a stuck 100%, and the speed figure is cleared rather than left stale.

**Tasks are keyed by tweet, not by the button**, which is why they survive X's in-app navigation:
scroll away, open another post, and the download continues while the pill shows its progress.
Come back to the original tweet and the button re-attaches to the running task instead of starting
a duplicate (clicking it just opens the list). A full page reload still loses them — they live in
page memory, not on disk.

Failures and exceptions use a separate banner: red border, ⚠, fixed at the top so a phone's bottom
bar can't cover it, tap to dismiss.

Files are named `author_tweetid.mp4`. The button shows progress and turns into `✓` when done.

### B. Command line

```bash
python -m pip install -U yt-dlp
# ffmpeg recommended (merging tracks, concatenating HLS segments)

python x_dl.py https://x.com/<user>/status/<id>
python x_dl.py urls.txt --dir D:/videos          # batch, one URL per line
python x_dl.py --probe https://x.com/...          # list available qualities only
python x_dl.py --cookies chrome https://x.com/... # login-gated content
python x_dl.py --proxy http://127.0.0.1:7897 ...  # go through a proxy
```

On Windows you can also drag a link or a `urls.txt` onto `x-dl.bat`.

### C. Android

Edge for Android (116+, since late 2024) supports extensions, so the userscript works there:

1. Edge → `⋯` → Settings → Extensions → Get extensions → search **Tampermonkey** → Add
2. Install the script from the same URL as above
3. Open `x.com`; the `⬇` button appears on videos as usual

Firefox for Android (120+) works too. **Chrome for Android does not support extensions at all**,
and iOS browsers can't run userscripts either.

Expect these differences on a phone:

| On desktop | On Android |
|---|---|
| `Alt+Shift+D` opens the panel | No keyboard — **long-press the `⬇` button** instead |
| `Shift` + click copies the link | Panel has a **Copy link** action |
| File System Access API available since Chrome/Edge 86 | Available on Android only from **Chrome/Edge 132** (early 2025); older builds fall back to plain downloads |
| Files >48MB stream to the folder you picked | Same, **but only after you pick a folder** — see below |

### The "small asks nothing, big asks every time" trap

Without a configured folder the two sizes take different paths, and the difference is visible:

- **< 48MB** → ordinary `<a download>` → the browser saves it to its download folder **silently**
- **≥ 48MB** → `showSaveFilePicker()` → a save dialog, and that API **always** asks; it has no
  "remember this location" concept of its own

That isn't a bug in the script, but the mixed behaviour is confusing. Two mitigations are built in:

1. **Since v1.7 the chosen file handle is remembered per filename**, so retrying or resuming the
   same video no longer re-prompts. The dialog is also given `id: 'xvd-save'`, so it opens in the
   folder you used last time.
2. **To remove prompts entirely, pick a folder once** (`Alt+Shift+D`, or long-press on a phone →
   "Save to" → "Choose"). After that both sizes write straight into it, no dialogs, resumable.

For anything big on a phone, the download-manager route still has the fewest moving parts:
long-press → **Copy link** → paste into 1DM, ADM or aria2 — they resume and don't care about
browser memory limits.

## How it works

The script tries these in order; the first hit wins:

1. **Hook `fetch` / `XMLHttpRequest`** — walk every JSON response recursively and attach any node
   carrying `video_info.variants` to the nearest tweet `rest_id`. Most effective while scrolling a timeline.
2. **Scan inline scripts** on first paint — first structurally, then by regex. This matters more than
   it sounds: X often embeds the tweet payload **as an escaped JSON string** (`\"legacy\":…`) inside
   another JSON blob, so `JSON.parse` succeeds but the walker never descends into a string. Regexing
   the raw script text for `video.twimg.com` URL patterns is the only way through.
3. **Syndication endpoint** — `cdn.syndication.twimg.com/tweet-result`, with a token derived from the
   tweet id. ~3KB, real bitrates, cheapest of the three.
4. **Re-fetch the tweet's HTML** — regex out every `video.twimg.com` link (~127KB).

On a tweet detail page the primary tweet's data never goes through XHR, so steps 2–4 do the work.
To keep that from being a visible delay, opening a `/status/<id>` page triggers a **prefetch** after
~0.9s: one 3KB syndication request, quietly cached, so clicking the button starts transferring
immediately. It retries nothing and costs nothing if you never click.
Steps 2 and 4 only accept a page when **exactly one media id** is present; with several (a thread
full of video replies) the target is ambiguous and the script refuses to guess rather than grabbing
the wrong video. The button shows `扫描` / `SYN` / `HTML` while it walks these paths.

Downloads go through `GM_xmlhttpRequest` with `responseType: 'blob'` (small files) or a `fetch`
stream into the File System Access API (large files); neither is affected by page CSP.

## Where files are saved

- **Default** — the browser's download folder (usually on C:). To change it globally, use
  `chrome://settings/downloads`.
- **Pick a folder in the script (recommended)** — `Alt+Shift+D` → "Save to" → "Choose".
  The directory handle is stored in IndexedDB, so every video is written straight there afterwards:
  no dialogs, resumable. "Reset" goes back to the browser default.
- **One-off for large files** — with no folder configured, files ≥48MB pop a save dialog, and
  Chrome remembers the last directory you used.

Directory handles rely on the File System Access API, and its permission model has a quirk worth
knowing: **the handle is remembered, the permission is not always.** After a reload or a restart,
`queryPermission()` can drop back to `prompt`, so a naive implementation "forgets" your folder and
silently dumps files into Downloads on C:.

What this script does instead:

- The handle itself is stored in IndexedDB, so the folder name survives — the panel shows
  `D:\videos (remembered, needs one grant)` rather than pretending nothing was set.
- Clicking a download button re-requests the permission **inside that click's user gesture**,
  so usually you just get a small "allow editing files" prompt and the download proceeds.
- If the permission still can't be obtained, the download **stops with an explanation** instead of
  quietly writing to C:. The panel has a one-click "Grant" for the same purpose.
- Nothing works in incognito (storage is wiped), and `x.com` and `twitter.com` are different origins,
  so each needs its own folder setting.

Firefox has no File System Access API, so only the default-folder option applies there.

## Large files and resuming

Assembling the whole response into a Blob means buffering the entire video in memory: fine for
tens of MB, but **hundreds of MB dies at 99%** — and the error looks like a network problem
(`HTTP 200 but empty body`, because the status code is fine while `response` is empty).

So the script sends a `HEAD` first:

- **< 48MB** — plain Blob download, one click and you're done.
- **≥ 48MB** — stream it: `fetch` a `ReadableStream`, flush to disk every 4MB, constant memory.

**Resuming**: if the target file already has bytes, the script takes its size and sends
`Range: bytes=N-`. The CDN replies `206` and writing continues from byte N. On failure it calls
`close()` to commit what has been written (rather than `abort()`, which discards), so the partial
file survives and the next click continues where it stopped.

For very large videos, the command line is steadier:

```bash
curl -C - --proxy http://127.0.0.1:7897 -o video.mp4 "<mp4 url>"
# or
aria2c -c -x8 -s8 -o video.mp4 "<mp4 url>"
```

`Shift` + click the button to copy the direct URL.

## Network self-check (`Alt+Shift+D`)

| Probe | What it tests | What a failure means |
|---|---|---|
| `x.com` | Same-origin `robots.txt` over the browser's real network path | The proxy/VPN is down, or a rule sends `x.com` direct |
| `video CDN` | `HEAD` against the last mp4 (no traffic cost) | Page works but the CDN doesn't → that domain isn't covered by your rules |
| `syndication` | Fallback resolution channel; **200 does not mean data** (see below) | Transport failure is one thing, `tombstone` is another |
| `local` | Groups cached for *this* tweet, plus the global cache size | Zero for this tweet means nothing was captured yet |
| `sources` | Which path produced the data: `hook` / `script-json` / `script-regex` / `doc-text` / `syndication` / `page-html` | Empty means no path has succeeded |
| `snapshot` | Regex the *current* DOM for `video.twimg.com` links | **Not a failure signal.** X removes the first-paint payload after hydrating, so this is often empty on a page that works fine |
| `player` | `data-testid` containers and raw `<video>` counts | `0 / 0` means the player never rendered at this moment |

The header shows the running version — check it first, because a stale install explains
a lot of "impossible" reports.

**"Copy report" includes a trace**, not just the summary: the last 60 timestamped steps
(click → each resolution attempt with its hit counts → chosen URL → transfer mode → resume
offset → commit size). When something fails, that's what to send — it says which step broke
rather than which symptom showed.

**About that syndication 200**: this endpoint is the public embed channel X uses to render tweet
cards on other sites, so 200 only means "request succeeded". For tweets flagged sensitive or
restricted it returns a 46-byte `{"__typename":"TweetTombstone"}` — no media, no `video_info`.
The panel shows it as a yellow `200 but tombstone` instead of pretending it's healthy, and the
downloader silently degrades to the hook or the HTML path. Note that the HTML for such tweets
also omits media for unauthenticated requests, so the HTML fallback depends on your session
(`credentials: 'include'`).

The panel also has "Re-test", "Copy report", "Clear cache", and the save-folder setting.
After switching Clash between rule and global mode, hit "Re-test" to compare — no page reload needed.

## Proxy / VPN

**The userscript goes wherever the browser goes; the CLI listens to nobody.**

| Clash state | Web page | Userscript | CLI |
|---|---|---|---|
| System proxy **on** | ✓ | ✓ | ✗ needs `--proxy` / env vars |
| TUN / virtual NIC **on** | ✓ | ✓ | ✓ zero config |
| System proxy on, rules **missing** `video.twimg.com` | ✓ loads | ⚠ downloads stall | ✗ |
| Both off | ✗ | — | ✗ |

The Windows "system proxy" setting only edits WinINET, which browsers honor but `curl`, Python and
yt-dlp ignore — they only read `HTTP_PROXY` / `HTTPS_PROXY` or their own `--proxy` flag.
Rule mode adds a trap: `x.com` and `video.twimg.com` are two different domains, and rule sets often
cover only the former. You end up with a page that loads fine, a button that appears, and a download
that stalls — which looks like a broken script but is really the CDN going direct.

## Troubleshooting

| Symptom | Fix |
|---|---|
| No button appears | Check the script is enabled, reload, and that `@match` covers the domain you're on |
| "All four paths failed" | Press `Alt+Shift+D`. Look at "scanned N / hit M": N=0 means the hook never fired; M=0 means the payloads genuinely had no video |
| `HTTP 200 but empty body` | Blob buffering couldn't hold the file. Since v1.5 anything ≥48MB streams instead; if it still fails use `curl -C -` |
| Dies at 99% | Same cause; since v1.5 the partial file is kept and can be resumed |
| Page fine, download stalls | In the self-check, `x.com` OK but `video CDN` failing → your rules don't cover `video.twimg.com`; switch to global |
| `SecurityError` dialog | User activation expired — click the button again (the URL is cached) |
| Everything lands on C: | `Alt+Shift+D` → "Save to" → "Choose", or change `chrome://settings/downloads` |
| `x_dl.py` SSL / connection errors | Add `--proxy http://127.0.0.1:7897` |
| `x_dl.py` reports login / private | Add `--cookies chrome` (or edge / firefox) |
| HLS download has no audio | ffmpeg missing, or you only got the video playlist; install ffmpeg and retry |

## Known limitations

- **HLS-only videos** (some old clips, live replays) can't be downloaded by the userscript; it copies
  the `.m3u8` URL to your clipboard for `x_dl.py` instead. Doing HLS remux in the browser is painful,
  and X often ships audio as a separate playlist — naive concatenation yields a silent video.
- **Sensitive / restricted tweets**: syndication returns a tombstone and the HTML omits media for
  unauthenticated requests, so those depend on your logged-in session.
- Tweets with multiple videos are downloaded sequentially, suffixed `_1`, `_2`.
- If X moves to a different CDN domain, the script's `@connect` list needs updating.

## What has been verified

Against real tweets:

- Variants on a tweet page: 320x568 / 480x852 / 720x1280 / 1080x1920 plus one m3u8; extraction picks 1080x1920
- CDN headers: `content-type: video/mp4`, `access-control-allow-origin: *`, `Accept-Ranges: bytes`
- `Range: bytes=1000000-` → `206`, with correct `Content-Length` and `Content-Range` — resume is viable
- yt-dlp download completed, `ftyp isom` header intact; without ffmpeg, `format: b` still works
  (X's mp4 variants are already muxed)
- Not verified: the in-browser hook path and File System Access behavior, for lack of a GUI environment

## Scope

Personal use, offline viewing, no redistribution. Please don't turn this into a site-wide scraper.

---

No LICENSE file yet — licensing is the author's call.
