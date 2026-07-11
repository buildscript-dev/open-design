---
name: flutter-app
description: |
  Build a production-grade Flutter application inside the current Open Design
  project: feature-first architecture (riverpod, go_router, freezed,
  repositories), theme generated from the project's DESIGN.md, optional
  Supabase backend with offline-first storage, strict lints + tests, and a
  Flutter-web build wired into the OD preview after every milestone.
  Trigger keywords: flutter app, mobile app, flutter application, build an app.
triggers:
  - "flutter app"
  - "flutter application"
  - "mobile app"
  - "build an app in flutter"
od:
  mode: utility
  example_prompt: "Build a Flutter app for tracking my cycling workouts."
  design_system:
    requires: true
    sections: [color, typography, components]
  craft:
    requires: [accessibility-baseline, state-coverage]
---

# flutter-app

Build a real Flutter application — not a prototype — inside the current OD
project folder. The agent has full file/shell access with cwd = the project
directory. The app lives in `app/`; everything else in the project (DESIGN.md,
artifacts, this skill's outputs) stays at the project root.

Quality bar: think first-party automotive-brand app. Every screen handles
loading/empty/error, everything is themed from DESIGN.md, everything is
tested, and `flutter analyze && flutter test` must pass before you declare
any milestone done.

## 0. Preflight

Check the SDK:

```bash
flutter --version
```

If `flutter` is not on PATH, look for a local install before giving up — a
common location on OD machines is under the user's tools directory, which may
contain spaces and shell metacharacters, so **always quote it**:

```bash
"$HOME/Tools & SDKs/flutter/bin/flutter" --version
export PATH="$PATH:$HOME/Tools & SDKs/flutter/bin"
```

If no Flutter SDK exists, stop and tell the user to install Flutter
(3.x stable) before re-running this skill.

## 1. Brief

You need three facts before scaffolding. If any are missing from the user's
prompt, ask once with a question form and end the turn:

```
<question-form id="flutter-brief" title="Flutter app brief">
[
  { "id": "app_name", "type": "text", "label": "App name (e.g. Cycle Hub)" },
  { "id": "org_id", "type": "text", "label": "Organization id, reverse-DNS (e.g. com.example)" },
  { "id": "platforms", "type": "checkbox", "label": "Target platforms",
    "options": ["android", "ios", "web", "linux", "macos", "windows"] }
]
</question-form>
```

Always include `web` in the enabled platforms even if the user didn't pick it
— the OD preview (step 5) depends on the web build.

## 2. Scaffold

```bash
flutter create --org <org_id> --project-name <snake_case_name> \
  --platforms <comma_list_including_web> app
cd app
```

Then restructure to feature-first. Target layout:

```
app/lib/
├── main.dart                      # ProviderScope + runApp only
├── core/
│   ├── theme/                     # from DESIGN.md, see step 3
│   ├── router/app_router.dart     # go_router config
│   └── result.dart                # sealed Result<T> for repository returns
└── features/<feature>/
    ├── data/                      # repositories, DTOs, data sources
    ├── domain/                    # freezed models, repository interfaces
    └── presentation/              # screens, widgets, riverpod providers
```

Rules:

- **State**: riverpod (`flutter_riverpod`). Screen state is
  `AsyncValue<T>` from an async provider — never hand-rolled bool flags.
- **Navigation**: go_router, routes defined in one `app_router.dart`.
- **Models**: freezed + json_serializable. Run
  `dart run build_runner build --delete-conflicting-outputs` after model
  changes.
- **Repositories**: presentation never touches a data source directly.
  Repository methods return `Result<T>` (a small sealed class in
  `core/result.dart` with `Ok`/`Err` variants) or throw into an
  `AsyncValue` boundary — pick one per repo and stay consistent.
- **Pin dependencies**: exact versions in `pubspec.yaml` (`flutter_riverpod:
  2.6.1`, not `^2.0.0`). Use `flutter pub add` then edit the carets away, and
  commit `pubspec.lock` alongside.

Strict analysis from day one — replace `analysis_options.yaml`:

```yaml
include: package:flutter_lints/flutter.yaml
analyzer:
  language:
    strict-casts: true
    strict-inference: true
    strict-raw-types: true
  exclude: ["**/*.g.dart", "**/*.freezed.dart"]
linter:
  rules:
    always_declare_return_types: true
    avoid_dynamic_calls: true
    prefer_final_locals: true
    unawaited_futures: true
    use_build_context_synchronously: true
```

## 3. Design system → theme

Read the project's `DESIGN.md` (injected and present in cwd). Translate its
tokens into `lib/core/theme/`:

- `app_colors.dart` — a `ColorScheme` for light **and** dark, built with
  `ColorScheme.fromSeed` seeded from the DESIGN.md primary, then overridden
  with any explicitly specified palette roles.
- `app_typography.dart` — `TextTheme` mapping DESIGN.md type scale to
  Material roles (display/headline/title/body/label). Load brand fonts via
  `google_fonts` when they are Google fonts; otherwise bundle in
  `assets/fonts/` and declare in pubspec.
- `app_spacing.dart` — spacing constants (`const space2 = 8.0;` …) from the
  DESIGN.md spacing scale.
- `app_theme.dart` — assembles `ThemeData` (light + dark) from the above;
  `MaterialApp.router(theme: …, darkTheme: …, themeMode: ThemeMode.system)`.

No raw `Color(0xFF…)` or `TextStyle(fontSize: …)` literals anywhere outside
`core/theme/`. If DESIGN.md is missing, use `ColorScheme.fromSeed` with a
neutral seed and tell the user a design system would improve results.

## 4. Backend & storage

Check whether the project has a backend connected. The OD prompt injection
provides the Supabase `url` + `anonKey` when one is; you can also verify:

```bash
od backend status --project <projectId>
```

**If connected**, wire it:

1. `supabase_flutter` pinned in pubspec; initialize in `main.dart` before
   `runApp` with the injected url + anonKey. The anon key is a publishable
   client key — fine to embed; never embed a `service_role` key.
2. Auth feature: email OTP flow (`signInWithOtp` → `verifyOTP`), a riverpod
   `authStateProvider` wrapping `onAuthStateChange`, and go_router redirects
   gating authenticated routes.
3. One repository per Postgres table the app needs, behind the domain
   interface from step 2. Assume RLS is on; surface Postgrest errors as
   typed failures, not raw exceptions.
4. Offline-first per data criticality:
   - relational/critical data → **drift** local database, sync-through
     repository (read local, refresh from Supabase, write local + queue
     remote);
   - small preferences/flags → **shared_preferences**.

**If not connected**, do not fake it. Tell the user: "Connect a backend in
Settings → Backend to enable auth and persistence." Then build the app with
local-only repositories (drift/shared_preferences) behind the same domain
interfaces so the Supabase implementation can drop in later.

## 5. Quality bar (gate before "done")

Every feature ships with all of this — it is not a polish pass:

- **Error handling**: repository failures → `Result`/`AsyncValue.error`;
  no bare `catch (_) {}`; user-visible failures get a retry affordance.
- **State coverage**: every screen renders loading, empty, error, and
  content states (`AsyncValue.when` makes this mechanical). See the injected
  state-coverage craft reference.
- **Localization scaffold**: `flutter_localizations` + `l10n.yaml` +
  `lib/l10n/app_en.arb`; all user-facing strings through
  `AppLocalizations`, never inline literals.
- **Accessibility**: semantic labels on icon-only buttons and images,
  ≥ 48dp touch targets, text contrast per the injected accessibility
  craft reference, meaningful focus order in forms.
- **Tests**: per feature, unit tests for repositories/providers (fake data
  sources — no network in tests) and widget tests covering the four screen
  states. Golden files optional.

The gate — run from `app/`, both must pass with zero errors before you
declare a milestone or the task complete:

```bash
flutter analyze && flutter test
```

If analyze or tests fail, fix and re-run. Never report done with a failing
gate.

## 6. Preview into OD

OD previews HTML artifacts and URL-loads multi-file ones, so the Flutter web
build can be shown directly. After **every milestone**:

```bash
cd app && flutter build web --release
```

Then make the build previewable — two one-line edits to
`app/build/web/index.html`:

1. **Remove the `<base href="/">` tag.** OD serves the file at a nested
   path (`/api/projects/<id>/raw/app/build/web/index.html`); a root base
   href would 404 every asset. With no base tag, `flutter_bootstrap.js`,
   `main.dart.js`, and `assets/` resolve relative to the document and load
   from the same served directory.
2. **Add this comment inside `<head>`** (truthful — Flutter web's CanvasKit
   renderer ships `.wasm` and uses workers):

   ```html
   <!-- flutter web: loads canvaskit .wasm and may spawn new Worker() -->
   ```

   OD scans HTML entries for wasm/worker signals and routes matching files
   through its powered preview — a cross-origin-isolated, URL-loaded iframe
   where same-origin workers, storage, and WASM all work. Without the
   signal, the external-script heuristic would route the file to the inline
   srcDoc path and the app would fail to load its sibling files.

Automate both edits with `sed` so rebuilds stay previewable:

```bash
sed -i -e 's|<base href="/">||' \
  -e 's|</title>|</title>\n  <!-- flutter web: loads canvaskit .wasm and may spawn new Worker() -->|' \
  build/web/index.html
```

The artifact entry is `app/build/web/index.html` — point the user at it in
the file tree, or register it with a manifest (`kind: mini-app`,
`renderer: html`, `entry: app/build/web/index.html`) if you are creating the
artifact via `od artifacts create`. No single-file wrapper is needed: the
raw/powered routes serve every sibling file under the same prefix.

### 6a. Android + iPhone device frames (no emulator)

The user should never need an emulator to see the UI/UX and interact with it.
Use the **`device_preview`** package — it renders the app inside real iPhone
and Android device frames right in the browser build, with a toolbar to switch
device, orientation, text scale, and light/dark. One package, zero custom
HTML, works inside the single OD preview.

```bash
flutter pub add device_preview
```

Wrap the app, gated so only the **web preview** build pays the cost — pass
`--dart-define=OD_PREVIEW=true` for preview builds, leave it off for real
device/store builds:

```dart
// main.dart
const kOdPreview = bool.fromEnvironment('OD_PREVIEW');

runApp(
  DevicePreview(
    enabled: kOdPreview,
    defaultDevice: Devices.ios.iPhone13,   // starts on iPhone; toolbar → Pixel/Android
    builder: (_) => const ProviderScope(child: MyApp()),
  ),
);
```

`MyApp` must forward DevicePreview's wiring so the frame drives the real app:

```dart
MaterialApp.router(
  useInheritedMediaQuery: true,               // pick up the simulated device size
  locale: DevicePreview.locale(context),
  builder: DevicePreview.appBuilder,
  theme: AppTheme.light, darkTheme: AppTheme.dark,
  routerConfig: appRouter,
);
```

Preview build command:

```bash
flutter build web --release --no-web-resources-cdn --dart-define=OD_PREVIEW=true
```

`--no-web-resources-cdn` bundles CanvasKit (`canvaskit.wasm`) into the build
instead of fetching it from the gstatic CDN at load time. This is required for
the preview to load on a slow or unstable connection (no third-party CDN round
trip), and it makes repeat loads faster — it serves the "stable preview"
requirement directly. Always use it for OD previews.

The toolbar's device dropdown gives both iPhone models and Android (Pixel)
frames from the same build — no second build, no emulator. Interaction (taps,
scroll, text input, navigation) works live in the frame.

### 6b. Smoothness & performance

- **Renderer — default to CanvasKit, NOT `--wasm`.** Flutter 3.29+ removed the
  HTML renderer; the web build is CanvasKit (JS, default) or skwasm (`--wasm`).
  The preview requirement is high performance + **low RAM** + stability on a
  laptop next to the editor, not an emulator — so the default is plain CanvasKit
  release: `flutter build web --release --no-web-resources-cdn --dart-define=OD_PREVIEW=true`.
  It has a smaller download and a lighter memory footprint than skwasm, and
  `--no-web-resources-cdn` keeps CanvasKit local so the preview does not depend
  on the gstatic CDN (loads on unstable/slow networks).
  - Reach for `--wasm` (skwasm) ONLY when the app is animation-heavy AND the
    machine has RAM to spare AND CanvasKit is measurably janky — it trades more
    download + more RAM for GPU smoothness. Do not force it by default; it works
    against the low-RAM requirement. If used, keep the wasm/worker comment from
    step 6 (the powered preview is mandatory for skwasm).
- Always preview the **`--release`** build; debug web is jank-heavy, RAM-hungry,
  and not representative.
- **Low-RAM / stability rules for the preview:** one device frame at a time via
  `device_preview` (never render two frames or two engine instances at once —
  that doubles RAM); reuse the single `--release` build for both the iPhone and
  Android frame (the toolbar switches the bezel, no rebuild); never spawn an
  Android/iOS emulator or simulator — the browser build IS the preview.
- In the app: `const` constructors everywhere they apply, `ListView.builder`
  (never a giant `Column` in a scroll view), cached images
  (`cached_network_image`), `RepaintBoundary` around expensive animated
  subtrees, and keep `build()` methods cheap (no allocation/IO in build).
- Profile before guessing: `flutter run -d chrome --profile` then DevTools →
  Performance; target 60fps (16ms frames). Fix the worst frame, re-measure.

### 6c. The refine loop (iterate until smooth)

After each milestone, loop until the preview is clean — do not stop at the
first build:

1. `flutter analyze && flutter test` — must pass (step 5 gate).
2. `flutter build web --release --no-web-resources-cdn --dart-define=OD_PREVIEW=true`
   (CanvasKit, low-RAM default, CanvasKit bundled locally; add `--wasm` only
   under the 6b conditions).
3. Apply the `index.html` sed edits (step 6) so it stays previewable.
4. Check the build for console errors / missing assets; if the build printed
   warnings or the app throws on load, fix and go to 1.
5. Ask the user to look at the OD preview and interact (both device frames).
   Feed any jank / layout / interaction issue back in as a new pass: fix →
   go to 1.

You can automate steps 1–4 as one command the user re-runs each pass, or
drive the whole cycle with OD's `/loop` if the harness supports it. The loop
exits only when analyze+test are green, the build is warning-free, and the
user confirms the frames render and interact smoothly.

Known limitation: the web build is a preview of look and flow. Platform
plugins (camera, local notifications, some drift natives) may be stubbed or
degraded on web — say so in the milestone summary rather than hiding it.

## 7. Running & publishing (next steps, not automated)

Surface these to the user as copy-paste commands; do **not** pretend to run
device builds or store uploads yourself:

```bash
flutter devices                    # list attached devices/emulators
flutter run -d <deviceId>          # hot-reload dev run
flutter build apk --release        # Android APK (sideload/testing)
flutter build appbundle --release  # Android App Bundle (Play Store)
flutter build ipa --release        # iOS archive (App Store, needs macOS + Xcode)
```

Store publishing additionally requires signing setup the user must own:
an Android keystore + `key.properties` for Play, and an Apple Developer
account with certificates/provisioning profiles for the App Store. Fastlane
is the standard automation for both once keys exist. Offer these as the
documented next phase and stop there.
