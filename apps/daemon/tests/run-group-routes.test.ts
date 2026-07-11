// Parallel run groups (POST/GET /api/run-groups) — fan-out + status
// aggregation. The routes are exercised over real HTTP against a real
// express app + real SQLite db + the real in-memory run store; only
// `startChatRun` (the agent spawn) is faked so no agent CLI is launched.

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';
import type http from 'node:http';
import type { ApiError, ApiErrorCode, RunGroupResponse } from '@open-design/contracts';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  closeDatabase,
  insertProject,
  listConversations,
  listMessages,
  openDatabase,
} from '../src/db.js';
import { sendApiError } from '../src/http/api-errors.js';
import { pinAssistantMessageOnRunCreate } from '../src/runtimes/chat-run-messages.js';
import { reconcileAssistantMessageOnRunEnd } from '../src/plugins/share-helpers.js';
import { createChatRunService } from '../src/runtimes/runs.js';
import {
  registerRunGroupRoutes,
  type RegisterRunGroupRoutesDeps,
} from '../src/routes/run-groups.js';

const KNOWN_AGENTS = new Set(['claude', 'codex', 'opencode']);

let server: http.Server;
let baseUrl: string;
let db: ReturnType<typeof openDatabase>;
let runs: ReturnType<typeof createChatRunService>;
const startChatRun = vi.fn(async (meta: Record<string, unknown>, run: unknown) => {
  // codex variants fail, everything else succeeds — gives the status
  // aggregation something asymmetric to observe.
  runs.finish(run, meta.agentId === 'codex' ? 'failed' : 'succeeded', 0, null);
});

beforeAll(async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'od-run-groups-'));
  db = openDatabase(dataDir, { dataDir });
  insertProject(db, { id: 'p1', name: 'Demo', createdAt: Date.now(), updatedAt: Date.now() });

  runs = createChatRunService({
    createSseResponse: () => ({ send() {}, end() {}, cleanup() {} }),
    createSseErrorPayload: (code: string, message: string) => ({ error: { code, message } }),
    // Evict terminal runs almost immediately so the tests can observe that
    // group status aggregation survives run-store eviction.
    ttlMs: 1,
  });

  const app = express();
  app.use(express.json());
  registerRunGroupRoutes(app, {
    db,
    // The run store is a @ts-nocheck module whose statuses infer as plain
    // strings; narrow it to the deps contract instead of loosening the route.
    design: { runs: runs as unknown as RegisterRunGroupRoutesDeps['design']['runs'] },
    http: {
      sendApiError: (res, status, code, message) =>
        sendApiError(res, status, code as ApiErrorCode, message),
    },
    agents: { getAgentDef: (id: string) => (KNOWN_AGENTS.has(id) ? { id } : null) },
    chat: { startChatRun },
    messages: { pinAssistantMessageOnRunCreate, reconcileAssistantMessageOnRunEnd },
    lifecycle: { isDaemonShuttingDown: () => false },
  });

  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('expected AddressInfo');
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  closeDatabase();
});

type GroupBody = RunGroupResponse & { error?: ApiError };

async function postGroup(body: unknown) {
  const resp = await fetch(`${baseUrl}/api/run-groups`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { resp, data: (await resp.json()) as GroupBody };
}

describe('POST /api/run-groups', () => {
  it('fans one prompt out to one run + one fresh conversation per variant', async () => {
    startChatRun.mockClear();
    const { resp, data } = await postGroup({
      projectId: 'p1',
      prompt: 'Make a landing page',
      variants: [{ agentId: 'claude' }, { agentId: 'codex', model: 'gpt-5-codex' }],
    });

    expect(resp.status).toBe(201);
    expect(data.projectId).toBe('p1');
    expect(data.prompt).toBe('Make a landing page');
    expect(data.variants).toHaveLength(2);
    expect(typeof data.id).toBe('string');
    expect(typeof data.createdAt).toBe('number');

    expect(data.variants).toMatchObject([
      { agentId: 'claude', model: null },
      { agentId: 'codex', model: 'gpt-5-codex' },
    ]);
    expect(new Set(data.variants.map((v) => v.runId)).size).toBe(2);
    expect(new Set(data.variants.map((v) => v.conversationId)).size).toBe(2);

    // Each variant went through the normal internal run path.
    expect(startChatRun).toHaveBeenCalledTimes(2);
    const metas = startChatRun.mock.calls.map(([meta]) => meta);
    expect(metas.map((m) => m.agentId).sort()).toEqual(['claude', 'codex']);
    for (const meta of metas) {
      expect(meta.projectId).toBe('p1');
      expect(meta.message).toBe('Make a landing page');
      expect(typeof meta.conversationId).toBe('string');
      expect(typeof meta.assistantMessageId).toBe('string');
    }

    // Isolation: each variant landed in its own persisted conversation with
    // the user prompt + pinned assistant message inside.
    const conversations = listConversations(db, 'p1');
    for (const variant of data.variants) {
      expect(conversations.some((c) => c.id === variant.conversationId)).toBe(true);
      const messages = listMessages(db, variant.conversationId);
      expect(messages.some((m) => m.role === 'user' && m.content === 'Make a landing page')).toBe(true);
      expect(messages.some((m) => m.role === 'assistant' && m.runId === variant.runId)).toBe(true);
    }
  });

  it('aggregates per-variant statuses from the run store, surviving eviction', async () => {
    const { data } = await postGroup({
      projectId: 'p1',
      prompt: 'Compare me',
      variants: [{ agentId: 'claude' }, { agentId: 'codex' }],
    });

    // ttlMs=1: wait until the terminal runs are evicted from the store.
    await vi.waitFor(() => {
      for (const variant of data.variants) {
        expect(runs.get(variant.runId)).toBeNull();
      }
    });

    const resp = await fetch(`${baseUrl}/api/run-groups/${data.id}`);
    expect(resp.status).toBe(200);
    const status = (await resp.json()) as GroupBody;
    expect(status.id).toBe(data.id);
    const byAgent = Object.fromEntries(
      status.variants.map((v: { agentId: string; status: string }) => [v.agentId, v.status]),
    );
    expect(byAgent).toEqual({ claude: 'succeeded', codex: 'failed' });
  });

  it('rejects fewer than 2 or more than 4 variants', async () => {
    const one = await postGroup({ projectId: 'p1', prompt: 'x', variants: [{ agentId: 'claude' }] });
    expect(one.resp.status).toBe(400);
    expect(one.data.error?.code).toBe('BAD_REQUEST');

    const five = await postGroup({
      projectId: 'p1',
      prompt: 'x',
      variants: Array.from({ length: 5 }, () => ({ agentId: 'claude' })),
    });
    expect(five.resp.status).toBe(400);
  });

  it('rejects unknown agents before creating any run or conversation', async () => {
    const before = listConversations(db, 'p1').length;
    const { resp, data } = await postGroup({
      projectId: 'p1',
      prompt: 'x',
      variants: [{ agentId: 'claude' }, { agentId: 'not-an-agent' }],
    });
    expect(resp.status).toBe(400);
    expect(data.error?.code).toBe('AGENT_UNAVAILABLE');
    expect(listConversations(db, 'p1').length).toBe(before);
  });

  it('rejects an unknown project and a missing prompt', async () => {
    const missingProject = await postGroup({
      projectId: 'nope',
      prompt: 'x',
      variants: [{ agentId: 'claude' }, { agentId: 'codex' }],
    });
    expect(missingProject.resp.status).toBe(404);

    const missingPrompt = await postGroup({
      projectId: 'p1',
      prompt: '   ',
      variants: [{ agentId: 'claude' }, { agentId: 'codex' }],
    });
    expect(missingPrompt.resp.status).toBe(400);
  });
});

describe('GET /api/run-groups/:id', () => {
  it('returns 404 for an unknown group', async () => {
    const resp = await fetch(`${baseUrl}/api/run-groups/no-such-group`);
    expect(resp.status).toBe(404);
  });
});
