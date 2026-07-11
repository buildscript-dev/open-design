// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { OpenTerminalButton } from '../../src/components/OpenTerminalButton';
import { I18nProvider } from '../../src/i18n';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function stubOpenTerminal(response: { status: number; body: unknown }) {
  const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
    if (String(input) === '/api/projects/project-1/open-terminal' && init?.method === 'POST') {
      return new Response(JSON.stringify(response.body), {
        status: response.status,
        headers: { 'content-type': 'application/json' },
      });
    }
    throw new Error(`unexpected fetch ${String(input)}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function renderButton(projectDir: string | null = '/home/user/projects/p1') {
  render(
    <I18nProvider initial="en">
      <OpenTerminalButton projectId="project-1" projectDir={projectDir} />
    </I18nProvider>,
  );
}

describe('OpenTerminalButton', () => {
  it('POSTs open-terminal and toasts the launched terminal name', async () => {
    const fetchMock = stubOpenTerminal({
      status: 200,
      body: { ok: true, command: 'konsole', path: '/home/user/projects/p1' },
    });

    renderButton();
    fireEvent.click(screen.getByTestId('open-terminal-button'));

    expect(await screen.findByText('Opened konsole')).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('shows the daemon error with the project path and a copy action on failure', async () => {
    stubOpenTerminal({
      status: 500,
      body: {
        error: {
          code: 'TERMINAL_NOT_AVAILABLE',
          message: 'No terminal emulator found on PATH. Open one manually at: /home/user/projects/p1',
          details: { path: '/home/user/projects/p1' },
        },
      },
    });

    renderButton('/home/user/projects/p1');
    fireEvent.click(screen.getByTestId('open-terminal-button'));

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('No terminal emulator found on PATH');
    expect(alert.textContent).toContain('/home/user/projects/p1');
    expect(screen.getByRole('button', { name: 'Copy path' })).toBeTruthy();
  });
});
