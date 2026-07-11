# Flutter kind — design spec

Date: 2026-07-11
Status: approved (brainstorm), building via loop
Sub-project 3 of the Claude-Design/Lovable parity effort. Depends on the
existing `skills/flutter-app` skill, the Play publishing pipeline, and the
Supabase backend depth (all landed on `feat/claude-design-lovable-parity`).

## Goal

Make Flutter a first-class OD project type with a native-feel build/preview/ship
loop: describe an app → agent scaffolds + builds it → see it live in iOS + Android
device frames (no emulator) → refine by commenting on / selecting widgets → run it
on a real phone (USB or wireless) → install via a QR code → publish to Play.

## Requirements (from the user)

- `flutter` project kind; native-like experience ("like Claude Code building a
  Flutter app that runs on my phone in real time").
- Live preview that updates in real time (hot restart), high performance, smooth,
  low RAM, **non-emulator**.
- iOS **and** Android device frames, both working, toggle.
- Refine by **comment/draw-to-edit** AND **select a widget to edit**.
- **Scan-to-install**: a QR code that installs the built app on the phone.
- **USB + wireless debugging**: run/test on a physical phone.
- "All permission access": the daemon is allowed to run `flutter`/`adb` and the
  flow surfaces the host/phone setup each capability needs.
- Testing: build + exercise the flutter project as part of the flow.

## Honest constraints (state these; do not hand-wave)

1. **Flutter web is CanvasKit — one `<canvas>`, no DOM.** OD's DOM-based
   click-to-edit cannot map a click to a widget the way it does for HTML.
   - Comment/draw-to-edit works via OD's coordinate overlay (`PreviewDrawOverlay`)
     → the region + note go to the agent.
   - **Select-a-widget** requires Flutter's widget inspector over the Dart **VM
     service** (same tech as Flutter DevTools "select widget"): hit-test at a
     coordinate → widget + source file/line. This is the real path; it is a
     distinct, larger unit and lands after the draw-to-edit loop works.
2. **Physical-device + QR install need real hardware + the Flutter SDK.** They can
   be built here but only the user can verify them (their phone, USB/wifi, SDK at
   `~/Tools & SDKs/flutter`). Every such unit ships with a written verification
   recipe, not a green CI check.
3. **A running `flutter run` web server must outlive a single agent turn** and OD
   must inject cross-origin-isolation headers CanvasKit needs — so the **daemon**
   owns the dev-server process lifecycle; the agent owns the code.

## Architecture

- **Kind:** add `'flutter'` to `ProjectKind` (`packages/contracts/src/api/projects.ts`).
- **Scaffold: agent-driven.** Create → empty project `kind='flutter'`, flutter-app
  skill auto-attached. First run: agent runs `flutter create` + builds. Daemon does
  not build Flutter.
- **Live preview: daemon-managed dev server** (`apps/daemon/src/integrations/flutter-preview.ts`):
  - spawn `flutter run -d web-server --web-port <P> --no-web-resources-cdn`
    (CanvasKit local, low-RAM, non-emulator).
  - watch `app/lib/**`; on save send hot-restart (`R`) to the process stdin.
  - **on-demand** lifecycle (start on preview open / "Start preview", stop when
    idle) — respects the low-RAM rule; tracked like a per-project sidecar.
  - OD preview iframe is **proxied through the daemon**, which adds `COOP: same-origin`
    + `COEP: require-corp` so CanvasKit wasm/workers load (raw dev-server omits them).
  - device frames from `device_preview` (iPhone + Pixel), inside the powered iframe.
- **Refine loop:**
  - draw/comment: reuse `PreviewDrawOverlay` coordinate marks → agent context
    block scoped to the region (already how OD comments scope HTML edits).
  - widget-select (later unit): daemon connects the run's VM service; a click
    coordinate → `WidgetInspectorService` hit-test → `{widget, file:line}` → the
    agent edits that widget; the overlay highlights it.
- **Physical device** (`apps/daemon/src/integrations/flutter-device.ts`):
  - `flutter devices` / `adb devices` → device list (USB + wireless).
  - wireless pairing: `adb pair <host:port> <code>` + `adb connect`.
  - run on device: `flutter run -d <deviceId>` (streamed).
  - install: `flutter build apk --release` → serve the APK over the daemon on the
    LAN → **QR code** of that URL → phone camera → download + install (sideload;
    the phone must allow unknown sources).
- **Permissions:** daemon capability to spawn `flutter`/`adb`; the flow reports
  exactly what the host needs (Flutter SDK on PATH, `adb`, USB debugging enabled on
  the phone, wireless-debug pairing) and fails with an actionable message when a
  prerequisite is missing — it never silently no-ops.

## Surfaces (three-step closure per capability)

- **Contracts:** `ProjectKind` += 'flutter'; DTOs for preview status
  (`FlutterPreviewStatus`), device list (`FlutterDevice`), install (QR url).
- **Daemon routes** (`apps/daemon/src/routes/flutter.ts`):
  `POST/DELETE /api/projects/:id/flutter/preview` (start/stop), `GET .../preview`
  (status + proxied url), `GET .../flutter/devices`, `POST .../flutter/run`
  (device), `POST .../flutter/install` (build apk + QR url), `GET .../flutter/apk`
  (serve the built apk).
- **Web:** flutter project preview panel (device-framed iframe + Start/Stop +
  device picker + "Run on phone" + "Install via QR"); comment/draw wired for
  flutter; widget-select toggle (later).
- **CLI:** `od flutter preview|devices|run|install` (all `--json`), mirroring the
  routes so external agents drive it headless.

## Build order (loop iterations)

1. `ProjectKind` 'flutter' + create flow + skill auto-attach (contracts/daemon/CLI/web) — testable.
2. `flutter-preview.ts` dev-server manager (spawn/hot-restart/stop) over an
   injectable spawner — unit-testable without the SDK; + routes + status DTO.
3. Daemon preview **proxy** with COOP/COEP + web iframe wiring + device frames.
4. Comment/draw-to-edit context for flutter previews.
5. `flutter-device.ts`: device list (mock `adb`/`flutter devices` parse) + run +
   wireless pair — unit-test the parsing; **user verifies on a real phone**.
6. APK build + LAN serve + **QR install** (QR generation testable; install =
   user-verified).
7. Widget-select via VM service (the big one) — attempt; may split to its own spec.
8. `od flutter` CLI + full dual-track + verification recipes.

## Testing & verification

- Unit (green in CI): kind enum + create; preview-server lifecycle over a fake
  spawner (start → hot-restart-on-save → stop); COOP/COEP proxy headers; device
  list parsing from recorded `adb`/`flutter devices` output; QR/url generation.
- **User-verified (hardware/SDK):** real hot-restart smoothness, run on the
  physical phone over USB + wireless, QR-scan install. Each ships a step-by-step
  recipe (two namespaced runtimes where a before/after helps).

## Out of scope (later)

- iOS *device* run (needs a Mac + Xcode signing); Android physical device first.
- App-store screenshot automation beyond what the play-publish skill already does.
