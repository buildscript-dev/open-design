// Shared DTOs for parallel run groups. `POST /api/run-groups` fans one
// prompt out to 2–4 agent/model variants on the same project — one run and
// one fresh conversation per variant, so concurrent agents never edit the
// same artifact file — and `GET /api/run-groups/:id` aggregates the
// per-variant run statuses so a client can compare the resulting designs
// side by side and keep a winner. Per-run streaming stays on the existing
// `GET /api/runs/:id/events`; a run group adds no new SSE surface.

import type { ChatRunStatus } from './chat.js';

/**
 * Inclusive bounds for `CreateRunGroupRequest.variants`. Runtime consts so
 * the daemon route and the `od run-group` CLI validate against the same
 * numbers (and so esbuild emits real JS for this otherwise type-only
 * module).
 */
export const RUN_GROUP_MIN_VARIANTS = 2;
export const RUN_GROUP_MAX_VARIANTS = 4;

/** One requested agent/model combination for `POST /api/run-groups`. */
export interface RunGroupVariantRequest {
  agentId: string;
  /** Agent-native model id; omitted = the agent's default model. */
  model?: string;
}

/** Request body for `POST /api/run-groups`. */
export interface CreateRunGroupRequest {
  projectId: string;
  /** The user prompt sent verbatim to every variant. */
  prompt: string;
  /** `RUN_GROUP_MIN_VARIANTS`–`RUN_GROUP_MAX_VARIANTS` variants. */
  variants: RunGroupVariantRequest[];
  /** Optional per-run options forwarded to the normal run-creation path. */
  skillId?: string;
  designSystemId?: string;
}

/**
 * One launched variant. `status` mirrors the run store while the run is
 * resident and keeps the last observed terminal status after the store's
 * TTL evicts the finished run.
 */
export interface RunGroupVariant {
  agentId: string;
  model: string | null;
  runId: string;
  conversationId: string;
  status: ChatRunStatus;
}

/** Response body for `POST /api/run-groups` and `GET /api/run-groups/:id`. */
export interface RunGroupResponse {
  id: string;
  createdAt: number;
  projectId: string;
  prompt: string;
  variants: RunGroupVariant[];
}
