import { describe, expect, it } from 'vitest';

import {
  RUN_GROUP_MAX_VARIANTS,
  RUN_GROUP_MIN_VARIANTS,
  type CreateRunGroupRequest,
  type RunGroupResponse,
} from '../src/index';

describe('run-group contracts', () => {
  it('bounds a group to 2-4 variants for daemon and CLI alike', () => {
    expect(RUN_GROUP_MIN_VARIANTS).toBe(2);
    expect(RUN_GROUP_MAX_VARIANTS).toBe(4);
    expect(RUN_GROUP_MIN_VARIANTS).toBeLessThan(RUN_GROUP_MAX_VARIANTS);
  });

  it('models one prompt fanned out to per-variant runs and conversations', () => {
    const request: CreateRunGroupRequest = {
      projectId: 'p1',
      prompt: 'Make a landing page',
      variants: [{ agentId: 'claude' }, { agentId: 'codex', model: 'gpt-5-codex' }],
    };
    const response: RunGroupResponse = {
      id: 'group-1',
      createdAt: 1,
      projectId: request.projectId,
      prompt: request.prompt,
      variants: [
        { agentId: 'claude', model: null, runId: 'run-1', conversationId: 'conv-1', status: 'running' },
        { agentId: 'codex', model: 'gpt-5-codex', runId: 'run-2', conversationId: 'conv-2', status: 'queued' },
      ],
    };
    expect(response.variants).toHaveLength(request.variants.length);
    expect(new Set(response.variants.map((v) => v.conversationId)).size).toBe(2);
  });
});
