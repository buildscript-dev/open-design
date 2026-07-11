// "Open terminal" header action, sibling of the HandoffButton: POST
// /api/projects/:id/open-terminal asks the daemon to spawn the OS terminal
// cd'd into the project's working directory. Success and failure surface
// through the shared transient Toast; the failure toast keeps a "Copy path"
// action so the user can cd manually when no emulator could be launched.

import { useState } from 'react';
import { Button } from '@open-design/components';
import { openProjectTerminal } from '../providers/registry';
import { useT } from '../i18n';
import { copyToClipboard } from '../lib/copy-to-clipboard';
import { Icon } from './Icon';
import { Toast } from './Toast';

interface Props {
  projectId: string;
  /** Project working directory, for the failure toast's copy affordance. */
  projectDir?: string | null;
}

type TerminalToast =
  | { tone: 'success'; message: string }
  | { tone: 'error'; message: string; path: string | null };

export function OpenTerminalButton({ projectId, projectDir }: Props) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState<TerminalToast | null>(null);
  const [copied, setCopied] = useState(false);

  async function open() {
    setBusy(true);
    setToast(null);
    setCopied(false);
    try {
      const result = await openProjectTerminal(projectId);
      setToast({
        tone: 'success',
        message: t('openTerminal.opened', { command: result.command ?? 'terminal' }),
      });
    } catch (err) {
      setToast({
        tone: 'error',
        message: err instanceof Error ? err.message : String(err),
        path: projectDir ?? null,
      });
    } finally {
      setBusy(false);
    }
  }

  const label = t('openTerminal.action');
  const errorPath = toast?.tone === 'error' ? toast.path : null;
  return (
    <>
      <Button
        size="icon"
        className="od-tooltip"
        aria-label={label}
        title={label}
        data-tooltip={label}
        data-tooltip-placement="bottom"
        data-testid="open-terminal-button"
        disabled={busy}
        onClick={() => void open()}
      >
        <Icon name="terminal" size={18} />
      </Button>
      {toast ? (
        <Toast
          message={toast.message}
          tone={toast.tone}
          role={toast.tone === 'error' ? 'alert' : 'status'}
          details={errorPath}
          actionLabel={
            errorPath ? (copied ? t('handoff.copied') : t('designFiles.copyPath')) : null
          }
          onAction={
            errorPath
              ? () => {
                  void copyToClipboard(errorPath).then((ok) => setCopied(ok));
                }
              : undefined
          }
          onDismiss={() => setToast(null)}
        />
      ) : null}
    </>
  );
}
