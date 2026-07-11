---
name: play-publish
description: |
  Publish the current project's Flutter Android app to Google Play from
  inside Open Design: build a signed release .aab (keystore walkthrough
  included), write per-locale store listings from the project brief and
  DESIGN.md, capture and decorate store screenshots, generate the icon and
  feature graphic, then validate and upload through `od publish android`
  (androidpublisher edits flow). Sibling of the flutter-app skill.
  Trigger keywords: publish to play store, google play, play console,
  release the app, app bundle upload.
triggers:
  - "publish to play store"
  - "publish to google play"
  - "play store release"
  - "upload to play console"
  - "release the android app"
od:
  mode: utility
  example_prompt: "Publish my cycling app to the Play Store internal track."
---

# play-publish

Take the Flutter app built by the flutter-app skill (or any Flutter app in
`app/`) all the way to a Google Play upload. The agent has full file/shell
access with cwd = the project directory. Everything you produce lives inside
the project: the bundle under `app/build/release/`, the listing under
`store-listing/`.

**Guardrail — read first:** the default track is `internal`. NEVER publish to
the `production` track unless the user has explicitly confirmed *in this
conversation* that they want a production release. Always run
`--validate-only` first and show the user the step log before any real
publish.

## 0. Preflight

Publishing is configured per project in the daemon (Settings → Publishing or
the CLI). Check it before doing any work:

```bash
od publish config status --project <projectId>
```

If it reports `not configured`, ask the user for the Android package name
and the Google Cloud service-account key file, then:

```bash
od publish config set --project <projectId> \
  --package-name com.example.app \
  --service-account /path/to/key.json
```

The key is stored by the daemon at rest (mode 0600) and never echoed back —
do not cat it, paste it into chat, or copy it into the project folder.

Also confirm the one-time Play Console steps are done (section 6). If the
app entry does not exist yet, the upload will fail with a clear
"create the app once in Play Console" error — surface that to the user
verbatim, it is not something you can automate.

## 1. Build a signed release bundle

Play only accepts release bundles signed with an upload key.

**If `app/android/key.properties` already exists**, skip to the build.

**Keystore walkthrough (first release):**

```bash
keytool -genkey -v -keystore "$HOME/upload-keystore.jks" \
  -keyalg RSA -keysize 2048 -validity 10000 -alias upload
```

Ask the user to run this themselves if they want to own the passphrase;
otherwise generate it and tell them where it is and that they must back it
up — losing the upload key means a support ticket with Google. Never commit
the keystore or `key.properties` (add both to `app/android/.gitignore`).

Create `app/android/key.properties`:

```properties
storePassword=<password>
keyPassword=<password>
keyAlias=upload
storeFile=<absolute path to upload-keystore.jks>
```

Wire it into `app/android/app/build.gradle.kts` (or `.gradle`) the standard
Flutter way: load `key.properties`, define a `release` signing config from
it, and point `buildTypes.release.signingConfig` at it. Also confirm
`applicationId` matches the configured package name exactly, and bump
`version:` in `pubspec.yaml` (Play rejects a versionCode it has seen
before).

Build and stage the bundle where `od publish android` looks by default:

```bash
cd app && flutter build appbundle --release
mkdir -p build/release
cp build/app/outputs/bundle/release/app-release.aab build/release/
```

## 2. Store listing text

Write `store-listing/<locale>/listing.json` for each locale the app ships
(at minimum the Play Console default locale, usually `en-US`):

```json
{
  "title": "Cycle Hub",
  "shortDescription": "Plan routes, track rides, sync workouts.",
  "fullDescription": "..."
}
```

Hard limits Play enforces — check them before writing the files:

- `title` ≤ 30 characters
- `shortDescription` ≤ 80 characters
- `fullDescription` ≤ 4000 characters

Write the copy from the project brief and DESIGN.md voice — the listing
should sound like the app, not like a template. Lead the full description
with the user problem, follow with 3-5 concrete feature lines, close with
any account/subscription facts Google requires you to disclose.

## 3. Screenshots

Play requires 2-8 phone screenshots, each 16:9 or 9:16, every side between
320px and 3840px. Two capture routes — pick per project:

- **integration_test route** (best when the app has stable test data): add a
  `integration_test/screenshots_test.dart` that pumps each key screen and
  calls `binding.takeScreenshot(...)`, run it headless on an Android
  emulator if one is available.
- **device_preview route** (no emulator needed): the flutter-app skill
  already wires `device_preview` into the web build. `flutter run -d
  web-server` (or serve the built web release), open it headless, pick the
  phone frame, and capture each key screen with OD's screenshot tooling.

Then decorate: write a tiny single-file HTML compositor artifact in the
project (plain HTML/CSS, no dependencies) that renders each raw capture in a
9:16 canvas with a short caption bar — DESIGN.md background color, one
benefit line per screen in the project's display font. Render it through the
OD preview and screenshot each frame at 1080×1920. Save the results as
`store-listing/<locale>/phoneScreenshots/01.png`, `02.png`, … in narrative
order (first screenshot carries most of the conversion weight).

## 4. Icon and feature graphic

- `store-listing/<locale>/icon.png` — 512×512, 32-bit PNG.
- `store-listing/<locale>/featureGraphic.png` — 1024×500 PNG.

Generate both with OD's image generation using the DESIGN.md palette and the
app's mark. If image generation is unavailable, fall back to authoring them
as SVG (flat shapes, brand colors, no raster effects) and rasterizing to PNG
at the exact sizes. Verify the dimensions with `file` or an image probe
before publishing — Play rejects wrong sizes at the validate step otherwise.

## 5. Validate, show, then publish

Dry-run the whole edits flow first (uploads and listing writes happen inside
a Google-side draft edit that is validated and then discarded — nothing goes
live):

```bash
od publish android --project <projectId> \
  --aab app/build/release/app-release.aab \
  --listing-dir store-listing \
  --track internal \
  --validate-only
```

Show the user the step log. Fix anything that failed (typical: version code
already used → bump `pubspec.yaml`; auth failed → service account not
linked; package not found → section 6, step 1). Only after the user has seen
the validation result and agreed, run the same command without
`--validate-only`. For any track other than `internal`, and *always* for
`production`, get an explicit confirmation first.

## 6. What stays manual (tell the user)

Google requires these once per app, by a human in Play Console — the API
cannot do them:

1. **Create the app** — All apps → Create app, with the exact package name.
2. **Content rating** — App content → Content rating questionnaire.
3. **Data safety** — App content → Data safety form.
4. **Privacy policy** — App content → add the privacy policy URL.
5. **Link the service account** — Users and permissions → invite the
   service-account email with Release permission.

Until 2-4 are done, Google accepts uploads to internal testing but blocks
promotion to open tracks. End every publish run by listing whichever of
these are still outstanding.
