# Malen

Built from the `pwa-pages-publish` skill template (server, service worker, Android shell and Pages workflow follow it; the app, the picker-based heart/download buttons and `IMMERSIVE`/`KIOSK_TOUCH` in `MainActivity.java` are app-specific).

Kids' drawing PWA for touch screens. Bun static server, no dependencies, no build step.

- `public/index.html` – the whole app (inline CSS/JS). 2400×1800 document; paint layer below the template, which is multiply-blended on top so white areas let colour through and black lines stay visible.
- `public/templates/<id>.svg` – 1600×1200 coloring pages. Black strokes and white fills only; dark pixels are bucket-fill boundaries. Third-party pages are CC0/public domain, listed in `public/templates/CREDITS.md`. Import new ones with `python3 scripts/normalize-template.py source.svg=public/templates/<id>.svg`, then add `<id>` to `TEMPLATES` in `index.html` and `sw.js` (the offline `ASSETS` list). Check the bucket doesn't leak: sketchy outlines with gaps are unusable.
- `public/sw.js` – cache-first service worker, precaches everything, works offline. CI stamps `BUILD` with the commit hash so every deploy gets a fresh cache (bump it by hand only when testing locally).
- `public/importer.js` – PostScript/EPS → SVG converter for custom templates (classic script, no DOM). A small stack-machine interpreter modelled on [claricle/postsvg](https://github.com/claricle/postsvg) (BSD-2-Clause; Ruby, so it can't run in the browser or WebView): tokenizer → interpreter with a graphics state → SVG. Beyond postsvg's operator set it implements what real EPS files need (`def`/`bind` shortcuts, stack ops, `if`/`ifelse`/`for`/`repeat`/`loop`, dictionaries, matrices, `arc`/`arcto`, clipping). Text, images and shadings are skipped; compressed (PDF-style) EPS such as Ghostscript's `eps2write` is rejected. Adobe Illustrator's tiger.eps converts within 0.1 s. Tests: `bun test`.
- `src/server.ts` – static server for `public/` (`PORT`, default 8790), always `no-cache`.

Controls: one finger draws, two fingers zoom and pan (mouse: wheel zooms, right-drag pans). The drawing is saved in IndexedDB.

Tools: pencil, brush, bucket (flood fill, stops at the template lines), stamp, eraser. Long-press the brush or stamp tool to resize it (slider with live preview; sizes are kept). The stamp tool slides up a palette of 12 shapes that are stamped in the selected colour with a tap. Long-press a colour swatch to change that colour.

Arrange tools: the wrench in the template menu lets you drag the tool column, the colour palette and the stamp palette and resize them with the corner handle (✓ done, ↺ reset). Position and size are stored in `localStorage` (`malen-layout`); they are clamped to the screen when applied, so rotating the device always keeps every panel visible, and rotating back restores the saved spot. The full-screen button sits top right and disappears while full screen (and in the installed app).

View mode: the eye button (next to the template button) hides tools, colours and the trash and shows save + share; one finger then pans. Save downloads a 2400×1800 PNG of the finished picture; share opens the native share sheet (Web Share with files, hidden where the browser can't share files). In the Android app both go through the bridge: `saveImage` writes to `Pictures/Malen` (MediaStore on Android 10+, storage permission on 8/9) and `shareImage` sends the PNG via `MainActivity$ShareProvider` to the system share sheet.

Custom templates: the upload button in the template menu adds your own page from an SVG or EPS file (including DOS EPS binary) or from a link (the site must allow cross-origin reads; otherwise download the file and choose it). EPS goes through `importer.js`; the SVG is then drawn by the browser twice, once normally (dark pixels are lines, light or saturated fills are not) and once with fills off (anything stroked is a line, in any colour), and the result is a 2400×1800 black-line PNG mask. Masks are stored in IndexedDB (key `custom` in the `malen` database), so they are available offline and behave exactly like the built-in pages, including bucket fill. Delete one with the trash badge on its tile (tap twice). Limits: 30 templates, 8 MB per file. The Android app opens the system file picker through `onShowFileChooser`. Line art works best; colour clipart turns into its dark outlines.

ZIP archives: a `.zip` (file or link, up to 50 MB) opens a file tree instead of importing straight away. Folders and files have checkboxes (folders tick or untick everything below them and show a partial state), SVG/EPS files are pre-selected, other files, encrypted entries and entries over 8 MB are greyed out, empty folders and `__MACOSX` are hidden. "Add (n)" converts the ticked files one by one: added files get a ✓, unreadable ones a ✗ (hover for the reason) and stay ticked for a retry; one added file opens straight away, several open the template menu. The reader in `importer.js` handles stored and deflated entries (via `DecompressionStream("deflate-raw")`, no library); ZIP64 and encryption are not supported, and the 8 MB limit applies to the real decompressed size, not the declared one.

Donations: the heart in the template picker opens a "Buy me a coffee" modal. It only appears over HTTPS or under the service worker and is gated behind a random multiplication for grown-ups; after the gate it shows a link to https://ko-fi.com/waldemarreusch (opened in the system browser inside the Android app). No third-party script is loaded.

Get the app: the download icon in the template picker (browser only) opens `public/guide.html`, an English/German tabbed guide (default from the browser language): join the Google group `waldemarreusch-beta-testers@googlegroups.com`, open the Play opt-in link, install; the direct `malen.apk` download is the alternative. The guide is not bundled into the APK/AAB.

## Android app

`android/` wraps the web app in a full-screen WebView, built without Gradle like `../teeth` (aapt2, javac, d8, zipalign, apksigner; needs the Android SDK at `$ANDROID_HOME` or `/data/android-sdk`):

```bash
bun android/build.ts      # → android/build/malen.apk, copied to public/malen.apk
/data/android-sdk/platform-tools/adb install -r android/build/malen.apk
```

The bundled `public/` files are served from a fake `https://appassets.malen.local/` origin (not `file://`), so the bucket tool can read canvas pixels and the drawing persists in IndexedDB. Inside the app (`window.AndroidBridge`) there is no service worker, no full-screen prompt and no APK button, and the donate gate opens the Ko-fi page in the system browser (the only URL the bridge accepts). The picker's download button appears only where `malen.apk` exists (GitHub Pages, or after a local build).

Signing: `android/malen-debug.keystore` (alias `malen`, password `android`, gitignored; override with `APP_KEYSTORE`). CI uses the repository secret `ANDROID_KEYSTORE_B64` (`base64 -w0 android/malen-debug.keystore`); without it every CI build gets a throwaway key and can't update an installed copy. The CI run number is the versionCode (`APP_VERSION_CODE`).

## Google Play (app "Malblock", package `com.github.lordvlad.draw`)

The Android package is `com.github.lordvlad.draw` and the app label "Malblock" (the web app and the sideload APK file are still called `malen`). `bun run bundle` (= `bun android/bundle.ts`) builds `android/dist/draw.aab`: aapt2 (proto) + javac + D8 + bundletool + jarsigner, no Gradle. It targets API 36 (Play's requirement for new apps and updates since 2026-08-31), needs a platform and build-tools >= 36 in the SDK, and downloads bundletool 1.18.3 to `$ANDROID_HOME/bundletool/` on first use. The sideload APK (`bun run android`) still targets 34.

- **Upload key:** created on the first run as `android/draw-upload.keystore` (PKCS12, RSA 4096, alias `draw-upload`) with a random password in `android/upload-key.txt`; both gitignored, back them up. It differs from the APK debug key, so a Play install and the sideloaded APK can't update each other. `CI` must be unset for that first run (the script refuses to invent a key in CI).
- **Edge-to-edge:** at target 35+ Android draws under the system bars. The app hides them (`IMMERSIVE`), so it needs no padding; `MainActivity` pads the page by the system-bar and cutout insets only when `IMMERSIVE` is off.
- **Upload and checks:** `bun run play [--track internal|alpha|beta|production] [--status draft|completed] [--fraction 0.2] [--notes "..."] [--version-code N] [--dry-run]` talks to the Publishing API (service-account key in `PLAY_SERVICE_ACCOUNT_JSON`, or `~/.config/teeth/play-service-account.json`; the account needs access to this app under Users and permissions). `--dry-run` uploads, assigns and validates, then discards the edit; `--version-code` promotes an uploaded build without re-uploading. Play only takes drafts until an app was published once (the script falls back to a draft with a warning). Open testing (`beta`) and production are refused ("Precondition check failed") until every "Set up your app" task in Play Console is done.

### Releases

`.github/workflows/release.yml` runs on tags `v*` (the commit must be on `main`): `vX.Y.Z` goes to production (environment `play-production`, you approve the run), `vX.Y.Z-RC1` (any suffix) to the internal track (repo variable `PLAY_TEST_TRACK` = `alpha` for closed or `beta` for open testing) and creates a GitHub pre-release. versionName is the tag without `v`, versionCode `100 + run number`, release notes are the annotated tag message (`de-DE`, 500 characters). Optional repo variable `PLAY_ROLLOUT_FRACTION` (e.g. `0.2`) makes production a staged rollout. Secrets: `PLAY_UPLOAD_KEYSTORE_B64`, `PLAY_UPLOAD_KEY_PASSWORD`, `PLAY_SERVICE_ACCOUNT_JSON` (plus `ANDROID_KEYSTORE_B64` for the Pages APK).

```bash
git tag -a v1.0.0-RC1 -m "Release notes shown in Play" && git push origin v1.0.0-RC1
```

### Store listing

`android/store/de-DE/` holds the German texts, the 512x512 icon, the 1024x500 feature graphic and four 1920x1080 screenshots of the real app (coloured with the app's own bucket tool). `bun run listing [--email <contact>] [--dry-run]` replaces the listing on Play with them. The privacy policy is `public/privacy.html`, published at https://lordvlad.github.io/draw/privacy.html (enter that URL in Play Console > App content > Privacy policy). Content rating, data safety, target audience and the other app-content forms have no API.

## Deploy

```bash
systemctl --user restart draw                 # ~/.config/systemd/user/draw.service, port 8790
tailscale serve --service=svc:draw --https=443 --bg http://127.0.0.1:8790   # first time: approve svc:draw in the admin console
```

URL: https://draw.anchovy-crocodile.ts.net/ (Tailscale service `svc:draw`; HTTPS is needed for the service worker and installing the app.)

Public: https://lordvlad.github.io/draw/ — `.github/workflows/pages.yml` publishes `public/` on every push to `main` (repo Settings → Pages → Source: GitHub Actions). All URLs are relative, so the app works under the `/draw/` subpath.
