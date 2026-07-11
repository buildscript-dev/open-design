---
name: react-app
description: |
  An interactive React application prototype — real function components,
  hooks, and state, not a static page — produced as a single `index.html`
  that loads React from a pinned CDN ESM import map and compiles inline JSX
  with Babel standalone. Use when the brief asks for a "React app", "React
  prototype", "component prototype", an interactive dashboard/tool/SPA, or
  any prototype where stateful behavior (filters, forms, lists, toggles) is
  the point.
triggers:
  - "react"
  - "react app"
  - "react prototype"
  - "component prototype"
  - "spa"
  - "interactive app"
  - "stateful prototype"
  - "web app"
od:
  mode: prototype
  platform: web
  scenario: design
  preview:
    type: html
    entry: index.html
    reload: debounce-100
  design_system:
    requires: true
    sections: [color, typography, components]
  craft:
    requires: [state-coverage]
---

# React App Prototype Skill

Produce a single, self-contained `index.html` that runs a real React app in the browser — no build step, no `node_modules`, no second file. The bundled `example.html` is the seed: it pins the CDN import map, the Babel setup, and the component-structure convention you must follow.

## How the runtime works (don't fight it)

- React and `react-dom/client` load through the pinned `<script type="importmap">` (`cdn.jsdelivr.net` — the CDN sibling templates already use). Keep the exact pinned versions from the example.
- JSX lives in ONE `<script type="text/babel" data-type="module" data-presets="react">` block, compiled in-browser by the pinned Babel standalone. Real JSX, no `React.createElement` by hand.
- **Destructure hooks from the default import** (`import React from "react"; const { useState, useMemo } = React;`) — the CDN's CJS→ESM bridge only guarantees the default export.
- The preview iframe is sandboxed without same-origin; CDN fetches still work (CORS `*`), but there is no `localStorage` — keep state in memory.

## Resource map

```
react-app/
├── SKILL.md      ← you're reading this
└── example.html  ← working seed: import map + Babel + component convention (READ FIRST)
```

## Component-structure convention (mandatory)

Follow the example's file anatomy exactly, in this order, each block labeled with a `// ──` comment:

1. **Design tokens** — all colors/type/spacing as CSS custom properties on `:root` in the `<style>` block, mapped from the active DESIGN.md. Components style themselves with classes defined there; no inline-style soup.
2. **Data** — inline seed data (`const INITIAL_… = […]`) at the top of the script. No fetches.
3. **Leaf components** — small, prop-driven, stateless function components (PascalCase), one concern each.
4. **Composite components** — assemble leaves; receive data + callbacks via props.
5. **`App`** — the single state owner. `useState`/`useMemo` live here (or in one obvious sub-owner); data flows down via props, changes flow up via callbacks.
6. **Mount** — exactly one `createRoot(document.getElementById("root")).render(<App />)` at the bottom.

Also:

- Put `data-od-id` on every top-level rendered region (header, each section) so comment mode and click-to-edit can target them.
- Keys on every list; controlled inputs for every form field.
- Cover the states the prototype implies: empty, loading-ish, populated, and error/validation where a form exists (state-coverage craft).

## Workflow

### Step 0 — Read the seed and the DESIGN.md
Read `example.html` end to end, then map the active design system's tokens onto the `:root` variables. Don't introduce parallel token names.

### Step 1 — Plan the component tree
State the component tree in one short line to the user before writing (e.g. `App → Header, StatRow(StatCard×3), TaskList(TaskItem)`), so they can redirect cheaply.

### Step 2 — Build `index.html`
Copy the seed's skeleton (head, import map, Babel script tags) verbatim, then replace tokens, data, and components per the convention above. Everything stays in the ONE entry file — that is what keeps click-to-edit and export working.

### Step 3 — Self-review (P0)
- [ ] App boots with no console errors; interactions actually mutate state.
- [ ] Import map + Babel versions still pinned; no other network requests.
- [ ] Single `index.html`; one Babel script block; one `createRoot` call.
- [ ] Tokens match DESIGN.md; single accent used sparingly.
- [ ] Empty and populated states both render sensibly.
- [ ] `data-od-id` present on top-level regions; list keys and controlled inputs everywhere.

## Output contract

```
index.html
```

Open Design derives the preview from the written project file. One short summary after writing the file — do not paste the full JSX source in chat.
