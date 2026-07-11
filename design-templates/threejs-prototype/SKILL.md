---
name: threejs-prototype
description: |
  A real-time 3D scene built with three.js — product visualization, hero-3D
  landing visuals, or 3D data visualization — produced as a single `index.html`
  that loads three.js from the pinned CDN ESM import map. Ships a full scene
  scaffold: renderer, camera, orbit controls, three-point lighting, and
  DPR-aware resize. Use when the brief asks for "three.js", "3D product",
  "product viz", "3D hero", "orbit view", "3D chart", or an interactive 3D
  object the user can drag to rotate. Open Design serves this in
  powered-preview mode so the WebGL2 pipeline actually runs.
triggers:
  - "three.js"
  - "threejs"
  - "3d product"
  - "product viz"
  - "3d hero"
  - "hero 3d"
  - "orbit view"
  - "3d data viz"
  - "3d chart"
  - "turntable"
  - "3d 场景"
od:
  mode: prototype
  platform: web
  scenario: design
  preview:
    type: html
    entry: index.html
    reload: debounce-100
  design_system:
    requires: false
    sections: [color, typography]
  craft:
    requires: [animation-discipline]
---

# Three.js Prototype Skill

Produce a single `index.html` that renders an interactive three.js scene full-screen with a typographic overlay — by adapting the bundled scaffold, **not** by hand-rolling raw WebGL (use `webgl-experience` for shader work).

## Why CDN imports are fine here

three.js is too large to inline. Load it through the pinned ESM import map in `example.html` (`cdn.jsdelivr.net` — the same CDN sibling templates already use for Chart.js). Three's renderer calls `getContext('webgl2')`, so Open Design renders the file in **powered preview**, which allows network loads. Keep the import map **pinned to the exact version in the example** and never add a bundler, `node_modules`, or a second file.

## Resource map

```
threejs-prototype/
├── SKILL.md      ← you're reading this
└── example.html  ← working product-viz scene scaffold (READ FIRST)
```

## Workflow

### Step 0 — Read the reference

Read `example.html` end to end. The scaffold you must preserve in every scene:

- pinned `<script type="importmap">` for `three` and `three/addons/`;
- `WebGLRenderer` with `antialias: true`, DPR clamped to 2, shadows, ACES tone mapping;
- `PerspectiveCamera` + `OrbitControls` with damping (and a sensible `target`);
- three-point lighting (hemisphere fill, shadow-casting key, colored rim);
- a `resize` handler updating camera aspect + renderer size;
- a `try/catch` boot that degrades to a readable message (never a blank page);
- HTML/CSS overlay (`kicker` → `h1` → `sub`) layered above the canvas.

### Step 1 — Choose the scene archetype

Pick ONE that fits the brief:

- **Product viz** (default, what the example ships): a single hero object on a soft-shadow ground disc, slow auto-rotate turntable, drag to orbit. Swap the placeholder geometry for one composed from three.js primitives (lathe, extrude, CSG-ish unions of boxes/cylinders) that reads as the product.
- **Hero 3D**: an abstract composition (instanced meshes, floating primitives, wireframe + solid pairing) behind a landing headline; dial `autoRotate` up slightly and disable zoom so scroll never gets trapped.
- **Data viz 3D**: bars/points/surfaces built by generating geometry from inline data arrays; add hover-independent legends in the HTML overlay — never rely on tooltips inside the canvas.

### Step 2 — Build `index.html`

- **One file.** Inline all data, generate all geometry in code, embed any texture as a `data:` URI. The only network requests allowed are the pinned import-map entries. This keeps click-to-edit and export working.
- Keep scene setup, materials, and the animation loop in clearly commented blocks so targeted edits stay cheap.
- `controls.enableDamping = true` and call `controls.update()` every frame; clamp `minDistance`/`maxDistance` so users can't get lost.

### Step 3 — Materials, lighting, brand

- Map the active DESIGN.md when present: page background + fog to the surface color, one accent to the rim light / emissive touches, overlay type to the design system's stack. Otherwise keep the example's restrained dark palette with a single vivid accent.
- One accent color, used at most twice (rim light + one emissive or overlay kicker). `MeshPhysicalMaterial`/`MeshStandardMaterial` only — no unlit `MeshBasicMaterial` for hero objects.
- Motion follows animation-discipline: slow, continuous, interruptible; user drag always overrides auto-rotate.

### Step 4 — Self-review (P0)

- [ ] Scene renders and orbits smoothly; the FPS badge updates.
- [ ] No console errors; import map pins exact versions.
- [ ] Resize keeps the render crisp (no stretching) and the camera aspect correct.
- [ ] Readable overlay contrast over the brightest frame.
- [ ] Degrades to a message (not a blank page) if WebGL or the CDN is unavailable.
- [ ] Single `index.html`; no extra files, no unpinned URLs.

## Output contract

```
index.html
```

Open Design derives the preview from the written project file. One short summary after writing the file — do not paste the full HTML source in chat.
