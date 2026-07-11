// @vitest-environment jsdom

// RunGroupCompare — the "Compare agents" parallel-run-group UI.
//
// Covers the three contract-critical behaviors:
//   1. multi-selecting agents + a prompt POSTs the exact
//      `POST /api/run-groups` body ({ projectId, prompt, variants });
//   2. polling `GET /api/run-groups/:id` re-renders the variant status chips;
//   3. a 404 from the poll (groups don't survive a daemon restart) flips the
//      panel into the expired state instead of erroring.

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RunGroupResponse } from '@open-design/contracts';

import {
  RunGroupCompare,
  useRunGroupCompare,
} from '../src/components/workspace/RunGroupCompare';
import type { AgentInfo } from '../src/types';

const AGENTS: AgentInfo[] = [
  { id: 'claude', name: 'Claude Code', bin: 'claude', available: true },
  { id: 'codex', name: 'Codex CLI', bin: 'codex', available: true },
  { id: 'gemini', name: 'Gemini CLI', bin: 'gemini', available: true },
  { id: 'aider', name: 'Aider', bin: 'aider', available: false },
];

function groupResponse(
  statuses: [RunGroupResponse['variants'][number]['status'], RunGroupResponse['variants'][number]['status']],
): RunGroupResponse {
  return {
    id: 'rg-1',
    createdAt: 0,
    projectId: 'proj-1',
    prompt: 'Make a pricing page',
    variants: [
      {
        agentId: 'claude',
        model: null,
        runId: 'run-a',
        conversationId: 'conv-a',
        status: statuses[0],
      },
      {
        agentId: 'codex',
        model: 'gpt-5-codex',
        runId: 'run-b',
        conversationId: 'conv-b',
        status: statuses[1],
      },
    ],
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function Harness({ onOpenConversation = () => {} }: { onOpenConversation?: (id: string) => void }) {
  const controller = useRunGroupCompare('proj-1');
  return (
    <RunGroupCompare
      agents={AGENTS}
      controller={controller}
      onOpenConversation={onOpenConversation}
    />
  );
}

async function openAndLaunch() {
  fireEvent.click(screen.getByTestId('run-group-compare-trigger'));
  fireEvent.click(screen.getByTestId('run-group-agent-claude'));
  fireEvent.click(screen.getByTestId('run-group-agent-codex'));
  fireEvent.change(screen.getByTestId('run-group-prompt'), {
    target: { value: 'Make a pricing page' },
  });
  // Async act flushes the create call's promise chain (works under both real
  // and fake timers — the mock resolves via microtasks, never a timer).
  await act(async () => {
    fireEvent.click(screen.getByTestId('run-group-launch'));
  });
  // Progress view is visible once the create call resolves.
  screen.getByTestId('run-group-status-claude');
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('RunGroupCompare', () => {
  it('POSTs { projectId, prompt, variants } for the multi-selected agents', async () => {
    const fetchMock = vi.fn(async () => jsonResponse(groupResponse(['queued', 'queued'])));
    vi.stubGlobal('fetch', fetchMock);

    render(<Harness />);
    fireEvent.click(screen.getByTestId('run-group-compare-trigger'));

    // Launch stays disabled until >= 2 agents AND a prompt are staged.
    const launch = screen.getByTestId('run-group-launch') as HTMLButtonElement;
    expect(launch.disabled).toBe(true);
    fireEvent.click(screen.getByTestId('run-group-agent-claude'));
    fireEvent.click(screen.getByTestId('run-group-agent-codex'));
    expect(launch.disabled).toBe(true);
    fireEvent.change(screen.getByTestId('run-group-prompt'), {
      target: { value: '  Make a pricing page  ' },
    });
    expect(launch.disabled).toBe(false);
    await act(async () => {
      fireEvent.click(launch);
    });
    screen.getByTestId('run-group-status-claude');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/run-groups');
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toEqual({
      projectId: 'proj-1',
      prompt: 'Make a pricing page',
      variants: [{ agentId: 'claude' }, { agentId: 'codex' }],
    });
  });

  it('polls the group and re-renders the per-variant status chips', async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .fn()
      // POST /api/run-groups
      .mockResolvedValueOnce(jsonResponse(groupResponse(['queued', 'queued'])))
      // First poll: one running, one already done.
      .mockResolvedValueOnce(jsonResponse(groupResponse(['running', 'succeeded'])))
      // Second poll: everything terminal — polling must stop after this.
      .mockResolvedValue(jsonResponse(groupResponse(['failed', 'succeeded'])));
    vi.stubGlobal('fetch', fetchMock);

    render(<Harness />);
    await openAndLaunch();
    expect(screen.getByTestId('run-group-status-claude').textContent).toBe('Queued');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(fetchMock.mock.calls[1]?.[0]).toBe('/api/run-groups/rg-1');
    expect(screen.getByTestId('run-group-status-claude').textContent).toBe('Running');
    expect(screen.getByTestId('run-group-status-codex').textContent).toBe('Done');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(screen.getByTestId('run-group-status-claude').textContent).toBe('Failed');

    // All variants terminal → the interval is gone; no further requests.
    const callsAfterSettle = fetchMock.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(fetchMock.mock.calls.length).toBe(callsAfterSettle);
  });

  it('marks the group expired when the poll 404s (daemon restarted)', async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(groupResponse(['queued', 'queued'])))
      .mockResolvedValue(jsonResponse({ error: 'not found' }, 404));
    vi.stubGlobal('fetch', fetchMock);

    render(<Harness />);
    await openAndLaunch();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(screen.getByTestId('run-group-expired')).toBeTruthy();
    // Expired stops polling and hides the per-variant cancel affordance.
    expect(screen.queryByTestId('run-group-cancel-claude')).toBeNull();
    const callsAfterExpiry = fetchMock.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(fetchMock.mock.calls.length).toBe(callsAfterExpiry);
  });

  it('opens a variant conversation and cancels an active variant through /api/runs/:id/cancel', async () => {
    const fetchMock = vi.fn(async () => jsonResponse(groupResponse(['running', 'queued'])));
    vi.stubGlobal('fetch', fetchMock);
    const onOpenConversation = vi.fn();

    render(<Harness onOpenConversation={onOpenConversation} />);
    await openAndLaunch();

    fireEvent.click(screen.getByTestId('run-group-open-codex'));
    expect(onOpenConversation).toHaveBeenCalledWith('conv-b');

    fireEvent.click(screen.getByTestId('run-group-cancel-claude'));
    const calls = fetchMock.mock.calls as unknown as Array<[string, RequestInit?]>;
    const cancelCall = calls.find(([url]) => String(url).includes('/cancel'));
    expect(cancelCall?.[0]).toBe('/api/runs/run-a/cancel');
    expect(cancelCall?.[1]?.method).toBe('POST');
  });
});
