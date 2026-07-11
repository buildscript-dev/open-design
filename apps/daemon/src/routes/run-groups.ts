// Parallel run groups (Claude Design parity, feature 1): fan one prompt out
// to 2–4 agent/model variants on the same project so the user can compare
// the resulting designs and keep the one they like.
//
// Isolation: each variant gets its OWN fresh conversation inside the
// project, so each variant's artifact lands separately and concurrent
// agents never edit the same artifact file. Per-variant orchestrator
// scratch workspaces (`RunWorkspaceProvenance` kind 'orchestrator-scratch')
// stay project-metadata-level provenance today — no per-run directory
// provisioning exists — so the conversation-per-variant fallback is the v1
// choice (documented in specs/current/claude-design-parity.md).
//
// Each variant reuses the normal internal run path — `design.runs.create`
// + `startChatRun`, the same pairing routine and orbit runs dispatch
// through — so streaming (`GET /api/runs/:id/events`), cancel, and
// assistant-message pinning behave exactly like a `POST /api/runs` run.

import type { Express, Request, Response } from 'express';
import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import {
  RUN_GROUP_MAX_VARIANTS,
  RUN_GROUP_MIN_VARIANTS,
  type ChatRunStatus,
  type RunGroupResponse,
  type RunGroupVariant,
} from '@open-design/contracts';
import { getProject, insertConversation, upsertMessage } from '../db.js';
import {
  assertSandboxProjectRootAvailable,
  SandboxImportedProjectError,
} from '../projects.js';

type SqliteDb = Database.Database;
type JsonRecord = Record<string, unknown>;

interface GroupChatRun {
  id: string;
  conversationId?: string | null;
  assistantMessageId?: string | null;
  agentId?: string | null;
  status: ChatRunStatus;
  createdAt?: number;
}

interface GroupRunService {
  create(meta: JsonRecord): GroupChatRun;
  get(id: string): GroupChatRun | null;
  start(run: GroupChatRun, starter: () => Promise<unknown>): GroupChatRun;
  wait(run: GroupChatRun): Promise<{ status: ChatRunStatus }>;
}

export interface RegisterRunGroupRoutesDeps {
  db: SqliteDb;
  design: { runs: GroupRunService };
  http: {
    sendApiError: (
      res: Response,
      status: number,
      code: string,
      message: string,
    ) => unknown;
  };
  agents: {
    getAgentDef: (agentId: string) => { id: string } | null | undefined;
  };
  chat: {
    startChatRun: (meta: JsonRecord, run: GroupChatRun) => Promise<unknown>;
  };
  messages: {
    pinAssistantMessageOnRunCreate: (db: SqliteDb, run: GroupChatRun) => void;
    reconcileAssistantMessageOnRunEnd: (
      db: SqliteDb,
      runs: GroupRunService,
      run: GroupChatRun,
    ) => void;
  };
  lifecycle: {
    isDaemonShuttingDown: () => boolean;
  };
}

interface ParsedVariant {
  agentId: string;
  model: string | null;
}

function toJsonRecord(value: unknown): JsonRecord {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as JsonRecord)
    : {};
}

export function registerRunGroupRoutes(app: Express, ctx: RegisterRunGroupRoutesDeps) {
  const { db, design } = ctx;
  const { sendApiError } = ctx.http;
  const { getAgentDef } = ctx.agents;
  const { startChatRun } = ctx.chat;
  const {
    pinAssistantMessageOnRunCreate,
    reconcileAssistantMessageOnRunEnd,
  } = ctx.messages;

  // ponytail: in-memory map, same lifetime as the in-memory run store the
  // group points into; move both to SQLite together if runs ever persist.
  const groups = new Map<string, RunGroupResponse>();

  // Live view: prefer the run store's current status; fall back to the last
  // terminal status frozen onto the group when the store evicted the run.
  const groupBody = (group: RunGroupResponse): RunGroupResponse => ({
    ...group,
    variants: group.variants.map((variant) => ({
      ...variant,
      status: design.runs.get(variant.runId)?.status ?? variant.status,
    })),
  });

  app.post('/api/run-groups', (req: Request, res: Response) => {
    if (ctx.lifecycle.isDaemonShuttingDown()) {
      return sendApiError(res, 503, 'UPSTREAM_UNAVAILABLE', 'daemon is shutting down');
    }
    const body = toJsonRecord(req.body);
    const projectId = typeof body.projectId === 'string' ? body.projectId : '';
    const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
    if (!projectId) return sendApiError(res, 400, 'BAD_REQUEST', 'projectId is required');
    if (!prompt) return sendApiError(res, 400, 'BAD_REQUEST', 'prompt is required');
    const variantsInput = Array.isArray(body.variants) ? body.variants : null;
    if (
      !variantsInput
      || variantsInput.length < RUN_GROUP_MIN_VARIANTS
      || variantsInput.length > RUN_GROUP_MAX_VARIANTS
    ) {
      return sendApiError(
        res,
        400,
        'BAD_REQUEST',
        `variants must be an array of ${RUN_GROUP_MIN_VARIANTS}-${RUN_GROUP_MAX_VARIANTS} { agentId, model? } entries`,
      );
    }
    const variants: ParsedVariant[] = [];
    for (const entry of variantsInput) {
      const record = toJsonRecord(entry);
      const agentId = typeof record.agentId === 'string' && record.agentId ? record.agentId : null;
      if (!agentId) {
        return sendApiError(res, 400, 'BAD_REQUEST', 'each variant requires an agentId');
      }
      if (record.model != null && typeof record.model !== 'string') {
        return sendApiError(res, 400, 'BAD_REQUEST', 'variant model must be a string when provided');
      }
      if (!getAgentDef(agentId)) {
        return sendApiError(res, 400, 'AGENT_UNAVAILABLE', `unknown agent: ${agentId}`);
      }
      variants.push({
        agentId,
        model: typeof record.model === 'string' && record.model ? record.model : null,
      });
    }
    const project = getProject(db, projectId);
    if (!project) return sendApiError(res, 404, 'NOT_FOUND', `unknown project: ${projectId}`);
    try {
      assertSandboxProjectRootAvailable(project.metadata);
    } catch (err) {
      if (err instanceof SandboxImportedProjectError) {
        return sendApiError(res, 400, 'BAD_REQUEST', err.message);
      }
      throw err;
    }
    const skillId = typeof body.skillId === 'string' && body.skillId ? body.skillId : null;
    const designSystemId =
      typeof body.designSystemId === 'string' && body.designSystemId ? body.designSystemId : null;

    const group: RunGroupResponse = {
      id: randomUUID(),
      createdAt: Date.now(),
      projectId,
      prompt,
      variants: [],
    };
    for (const [index, variant] of variants.entries()) {
      const now = Date.now();
      const conversationId = randomUUID();
      insertConversation(db, {
        id: conversationId,
        projectId,
        title: `Variant ${index + 1}: ${variant.agentId}${variant.model ? ` (${variant.model})` : ''}`,
        sessionMode: 'design',
        createdAt: now,
        updatedAt: now,
      });
      upsertMessage(db, conversationId, {
        id: randomUUID(),
        role: 'user',
        content: prompt,
        startedAt: now,
        endedAt: now,
      });
      const meta: JsonRecord = {
        projectId,
        conversationId,
        assistantMessageId: randomUUID(),
        agentId: variant.agentId,
        message: prompt,
        sessionMode: 'design',
        ...(variant.model ? { model: variant.model } : {}),
        ...(skillId ? { skillId } : {}),
        ...(designSystemId ? { designSystemId } : {}),
        ...(project.metadata ? { projectMetadata: project.metadata } : {}),
      };
      const run = design.runs.create(meta);
      try {
        pinAssistantMessageOnRunCreate(db, run);
      } catch (err) {
        console.warn('[run-groups] message create pin failed', err);
      }
      reconcileAssistantMessageOnRunEnd(db, design.runs, run);
      const entry: RunGroupVariant = {
        agentId: variant.agentId,
        model: variant.model,
        runId: run.id,
        conversationId,
        status: run.status,
      };
      // Freeze the terminal status onto the group entry before the run
      // store's TTL evicts the finished run, so `GET /api/run-groups/:id`
      // keeps aggregating after eviction.
      design.runs.wait(run)
        .then((finalStatus) => { entry.status = finalStatus.status; })
        .catch(() => {});
      group.variants.push(entry);
      design.runs.start(run, () => startChatRun(meta, run));
    }
    groups.set(group.id, group);
    res.status(201).json(groupBody(group));
  });

  app.get('/api/run-groups/:id', (req: Request, res: Response) => {
    const id = typeof req.params.id === 'string' ? req.params.id : '';
    const group = id ? groups.get(id) : undefined;
    if (!group) return sendApiError(res, 404, 'NOT_FOUND', 'unknown run group');
    res.json(groupBody(group));
  });
}
