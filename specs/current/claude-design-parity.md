# Claude Design parity — gap analysis

Status: gaps 1–3 implemented in working tree (uncommitted), 2026-07-10. Validation on combined tree: `pnpm guard` 78/78, `pnpm typecheck` clean, contracts 234 pass, web 4291 pass. Daemon full suite has pre-existing failures (reproduced identically on clean `main` via stash baseline: amr-session-resume, connection-test kimi, routines, run-retry — environment/mock-CLI dependent); all 16 new daemon tests pass. Maps Claude Design's experience onto Open Design 0.14.1 and ranks the remaining gaps. File references verified against the current tree.

## Already at parity (no work)

| Claude Design capability | Open Design equivalent |
|---|---|
| Click element → edit | Manual edit mode: `apps/web/src/edit-mode/bridge.ts`, `apps/web/src/edit-mode/source-patches.ts`, `apps/web/src/components/ManualEditPanel.tsx`, wired through `FileViewer.tsx` |
| Comment on design → agent edits scoped to it | Comment pins + visual marks: `apps/web/src/comments.ts` (`renderCommentAttachmentContext` hard-scopes the agent), `PreviewDrawOverlay.tsx`, comment bridge in `apps/web/src/runtime/srcdoc.ts` |
| Agent-native loop (brief → direction → stream → critique → deliver) | Runs/SSE: `POST /api/runs` + `GET /api/runs/:id/events` (`apps/web/src/providers/daemon.ts`) |
| Claude models | Claude Code adapter `apps/daemon/src/runtimes/defs/claude.ts` + 24 other CLIs |
| — (Claude Design has no local models) | BYOK incl. Ollama/OpenAI-compatible: `apps/daemon/src/runtimes/byok-opencode.ts`, `ByokChatProtocol` in `packages/contracts/src/api/chat.ts` |
| — (no BYO CLI) | User-defined CLIs, zero code: `~/.open-design/agents.local.json` (`apps/daemon/src/runtimes/local-profiles.ts`) |
| Session continuity | Resume across turns: `apps/daemon/src/agent-session-resume.ts`, SQLite `agent_sessions` |
| Export | HTML/PDF/PPTX/MP4 export pipeline |

## Gaps (ranked)

### 1. Multi-agent parallel runs (missing)

Run store already allows concurrent non-terminal runs (`apps/daemon/src/runtimes/runs.ts`), but nothing spawns or coordinates more than one. Target: fan one prompt out to N agents/models on the same project, compare results side by side, pick a winner.

Touch: new orchestration in `apps/daemon/src/` reusing `runs.ts`; contract types in `packages/contracts/src/api/`; route in daemon routes; `od` CLI subcommand; web UI surface for launching + comparing.

### 2. Backend integration, Lovable-style (missing)

Deploy exists but static-only (`apps/daemon/src/deploy.ts`: Vercel + Cloudflare Pages). No database/auth provisioning. Target: connect a Supabase project (URL + anon key), inject credentials into generated prototypes, prompt-side guidance so agents wire CRUD/auth against it.

Touch: `apps/daemon/src/integrations/supabase.ts` mirroring `deploy.ts` config pattern; contract types; route; `od` CLI; settings UI.

### 3. Project kinds: react-app / flutter / 3d (partial)

`ProjectKind` = `prototype | deck | template | other | brand | image | video | audio` (`packages/contracts/src/api/projects.ts:9`). Websites/React UI ship as `prototype`. Missing: real-app scaffolds.

Pragmatic path: 3D = three.js design-template + skill under existing `prototype` kind (no new toolchain); react-app = template with import-map React; flutter = new kind requiring Flutter SDK toolchain — defer, big lift.

### 4. Not gaps

Click-to-edit, comments, local models, CLI adapters, resume — all shipped (see table above).

## Sequencing

1 → 2 → 3 (templates only). Flutter kind deferred. Each feature lands with the three-step closure from `AGENTS.md`: daemon route + contracts DTO + web UI + `od` CLI, validated by `pnpm guard`, `pnpm typecheck`, package-scoped tests.

## Feature 1 implementation notes (run groups, landed)

- Shipped: `POST /api/run-groups` + `GET /api/run-groups/:id` (`apps/daemon/src/routes/run-groups.ts`), DTOs in `packages/contracts/src/api/run-groups.ts`, CLI `od run-group start|status` (`apps/daemon/src/cli.ts`). Each variant dispatches through the same internal run path routine/orbit runs use (`design.runs.create` + `startChatRun`), so per-run streaming/cancel stay on the existing `/api/runs/:id/*` endpoints.
- Isolation choice: one NEW conversation per variant inside the project (each variant's artifact lands separately). The `orchestrator-scratch` workspace provenance (`apps/daemon/src/workspace-contract.ts`) is project-metadata-level only — nothing provisions per-run scratch directories yet — so per-variant scratch workspaces would have needed new machinery; conversation-per-variant reused existing code.
- Group persistence: in-memory `Map` on the daemon, deliberately matching the in-memory run store it points into (runs are not persisted; a SQLite group table would dangle after restart). Terminal statuses are frozen onto the group before the run store's TTL evicts finished runs.
- Web UI: pending — handled separately. It should `POST /api/run-groups` with `{ projectId, prompt, variants: [{ agentId, model? }] (2–4), skillId?, designSystemId? }`, poll `GET /api/run-groups/:id` for `{ variants: [{ agentId, model, runId, conversationId, status }] }`, and stream each variant via the existing `GET /api/runs/:id/events`.
