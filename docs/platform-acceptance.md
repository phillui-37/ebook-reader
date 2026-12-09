# Target MVP platform acceptance

## Clean install and runtime

Test with an empty app-data directory on each target. Use a scratch library and record the OS, CPU, runtime and artifact name. Open an EPUB, PDF and TXT, use an external child WebView, perform sync, then restart and reopen each saved position. Verify the supplied site profiles load at first start.

- **Windows x64 and ARM64**. Build via `npm run build:win:x64` or `npm run build:win:arm64` (outputs under `artifacts/`). Install the matching MSI or extract the matching portable ZIP to a writable directory. Microsoft Edge WebView2 Runtime is required. Check both installer and portable behavior on each architecture.
- **Linux x64**. Use a system with WebKitGTK 4.1 and the AppImage's runtime dependencies. Make the AppImage executable and launch it. If the distribution requires FUSE 2 for AppImage mounting, install its compatibility package or use AppImage extraction.
- **macOS arm64**. On Apple Silicon, mount the DMG, drag Shuyu.app into Applications, eject the DMG, and launch from Applications. WKWebView ships with macOS. Record any Gatekeeper result for the artifact being tested.
- **Android arm64 and x86_64**. Install the matching APK on an Android 7.0/API 24 or later device with Android System WebView. Build with the Android SDK Platforms 35 through 37, Build Tools, NDK and JDK. Use `adb install <file.apk>` or the package installer. The project acceptance plan starts with the `ReaderPixelFold_API35` emulator and includes arm64 phone, tablet and foldable hardware checks. Verify the signing identity and upgrade behavior when testing a release build.

## Portable relocation

1. Extract the ZIP and check for `shuyu.exe`, `portable.marker`, `PORTABLE-README.txt` and `site-profiles/`.
2. Launch it, save local progress and establish a test WebView session. Confirm the app creates `data/` beside the executable.
3. Close the app completely. Move the entire extracted directory, including `data/`, to another writable path and launch from the new path.
4. Check that the shelf, progress and WebView profile follow the directory. Open test books from valid paths and exercise relinking when a book path moved.

## Android and foldables

- With the frontend unresponsive, press Back and verify the foreground task backgrounds once after 1.5 seconds. A reply that arrives after the timeout should have no effect.
- With reading tools or an app dialog open, press hardware or gesture Back once. Only the top overlay closes.
- Open an external book and follow a link. Back should navigate within the child WebView, then close the reader and return to the shelf when child history is exhausted. Check the same action from a local reader. Back from a secondary screen returns to the shelf. Shelf-root Back backgrounds the task.
- While reading, turn several pages, pause briefly, background the app, then kill its background process. Reopen and check the last durable EPUB CFI, TXT offset or PDF page. Also test the external reader with a verified, persistable observation and a live service account.
- Rotate and fold/unfold repeatedly, both during reading and while backgrounding and resuming. Open a book at a known anchor beforehand. Check that the anchor is restored after the final layout settles and that subsequent turns save normally.
- Test vertical and horizontal text, paired image EPUB pages and PDFs with a horizontal two-segment viewport. The left and right panes should align to the reported segments and keep content clear of the hinge. Verify consecutive pages are visible in paired mode and each turn advances a spread. In single-page mode, verify the page stays inside one segment. Also test the 600 CSS px spread threshold on a WebView that exposes a single viewport.
- Rotate with an external child WebView displayed and with a dialog covering it. Check that child bounds follow the new layout and the overlay still owns Back.

## Automated verification and manual acceptance

`npm run ci:check` runs Solid 2.0 lint, TypeScript checks, frontend tests, the production build and the offline Rust core test suite. `cargo check --manifest-path src-tauri/Cargo.toml --all-targets --offline` checks the Tauri host for the current compiler target. CI runs these commands on Windows, Linux and macOS (plus an Android x86_64 debug APK build on owner runs). The release workflow builds and uploads the target artifacts independently.

Device and live-service acceptance remains a separate gate. Record actual installs, physical fold behavior, the user-selected local book samples, Nextcloud download and two-device sync, and the Bilinovel and Kindle JP login, metadata, save and restore matrix. Record positioning fallbacks and obtain user acceptance where a provider offers lower precision. The original acceptance conditions are in the [reader plan](../reader-plan.md).
