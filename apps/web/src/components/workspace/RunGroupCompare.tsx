// RunGroupCompare — "Compare agents" entry point for parallel run groups.
//
// Lives next to the composer-footer agent selector (ProjectView's
// `executionControls`). The trigger opens a popover where the user picks 2–4
// installed agents plus a prompt; Launch calls `POST /api/run-groups`, which
// fans the prompt out to one run + one fresh conversation per variant. The
// popover then shows the group's variants with live status chips (polled via
// `GET /api/run-groups/:id`) and an Open button per variant that jumps to the
// variant's own conversation — streaming/artifacts render through the
// EXISTING conversation UI, this panel never streams anything itself.
//
// The group state lives in `useRunGroupCompare` (called by ProjectView, which
// outlives conversation switches) because ChatPane — and therefore this
// component when rendered in the composer footer — is keyed by the active
// conversation id and remounts on every switch. Keeping the group above the
// remount boundary is what lets "Open" switch conversations without losing
// the comparison card.

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  RUN_GROUP_MAX_VARIANTS,
  RUN_GROUP_MIN_VARIANTS,
  type ChatRunStatus,
  type RunGroupResponse,
} from '@open-design/contracts';
import { Button, Textarea } from '@open-design/components';
import { useT } from '../../i18n';
import type { Dict } from '../../i18n/types';
import { cancelChatRun, createRunGroup, fetchRunGroup } from '../../providers/daemon';
import type { AgentInfo } from '../../types';
import { agentDisplayName } from '../../utils/agentLabels';
import { isVisibleLocalCliAgent } from '../../utils/visibleAgents';
import { AgentIcon } from '../AgentIcon';
import { Icon } from '../Icon';
import styles from './RunGroupCompare.module.css';

const RUN_GROUP_POLL_INTERVAL_MS = 2000;

const TERMINAL_STATUSES: ReadonlySet<ChatRunStatus> = new Set([
  'succeeded',
  'failed',
  'canceled',
]);

const STATUS_LABEL_KEY: Record<ChatRunStatus, keyof Dict> = {
  queued: 'runGroup.status.queued',
  running: 'runGroup.status.running',
  succeeded: 'runGroup.status.succeeded',
  failed: 'runGroup.status.failed',
  canceled: 'runGroup.status.canceled',
};

function allVariantsSettled(group: RunGroupResponse): boolean {
  return group.variants.every((variant) => TERMINAL_STATUSES.has(variant.status));
}

export interface RunGroupCompareController {
  group: RunGroupResponse | null;
  /** The daemon 404'd the group (groups don't survive a daemon restart). */
  expired: boolean;
  launching: boolean;
  launchError: string | null;
  launch: (prompt: string, agentIds: string[]) => Promise<boolean>;
  cancelVariant: (runId: string) => void;
  dismiss: () => void;
}

/**
 * Owns one active run group per project: launch, status polling (stops once
 * every variant is terminal or the group expires), and dismissal.
 */
export function useRunGroupCompare(projectId: string): RunGroupCompareController {
  const [group, setGroup] = useState<RunGroupResponse | null>(null);
  const [expired, setExpired] = useState(false);
  const [launching, setLaunching] = useState(false);
  const [launchError, setLaunchError] = useState<string | null>(null);

  // A group belongs to one project; drop it when the project changes.
  useEffect(() => {
    setGroup(null);
    setExpired(false);
    setLaunching(false);
    setLaunchError(null);
  }, [projectId]);

  useEffect(() => {
    if (!group || expired || allVariantsSettled(group)) return;
    let disposed = false;
    const timer = window.setInterval(() => {
      void fetchRunGroup(group.id).then((next) => {
        if (disposed) return;
        if (next === 'expired') {
          setExpired(true);
          return;
        }
        // `null` = transient fetch failure; keep the last snapshot and retry.
        if (next) setGroup(next);
      });
    }, RUN_GROUP_POLL_INTERVAL_MS);
    return () => {
      disposed = true;
      window.clearInterval(timer);
    };
  }, [group, expired]);

  const launch = useCallback(
    async (prompt: string, agentIds: string[]) => {
      setLaunching(true);
      setLaunchError(null);
      try {
        const created = await createRunGroup({
          projectId,
          prompt,
          variants: agentIds.map((agentId) => ({ agentId })),
        });
        setExpired(false);
        setGroup(created);
        return true;
      } catch (err) {
        setLaunchError(err instanceof Error ? err.message : String(err));
        return false;
      } finally {
        setLaunching(false);
      }
    },
    [projectId],
  );

  const cancelVariant = useCallback((runId: string) => {
    // Per-variant cancel rides the existing single-run endpoint; the next
    // poll reflects the resulting 'canceled' status on the group.
    cancelChatRun(runId);
  }, []);

  const dismiss = useCallback(() => {
    setGroup(null);
    setExpired(false);
    setLaunchError(null);
  }, []);

  return { group, expired, launching, launchError, launch, cancelVariant, dismiss };
}

interface Props {
  agents: AgentInfo[];
  controller: RunGroupCompareController;
  /** Jump to a variant's conversation (refresh list + select, in the parent). */
  onOpenConversation: (conversationId: string) => void;
}

export function RunGroupCompare({ agents, controller, onOpenConversation }: Props) {
  const t = useT();
  const { group, expired, launching, launchError, launch, cancelVariant, dismiss } =
    controller;
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const [prompt, setPrompt] = useState('');
  const wrapRef = useRef<HTMLDivElement | null>(null);

  // Close on outside mousedown / Escape (same pattern as InlineModelSwitcher).
  useEffect(() => {
    if (!open) return;
    const onMouseDown = (event: MouseEvent) => {
      if (wrapRef.current?.contains(event.target as Node)) return;
      setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onMouseDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onMouseDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const installedAgents = agents.filter(
    (agent) => agent.available && isVisibleLocalCliAgent(agent),
  );

  const toggleAgent = (id: string) => {
    setSelected((curr) => {
      if (curr.includes(id)) return curr.filter((existing) => existing !== id);
      if (curr.length >= RUN_GROUP_MAX_VARIANTS) return curr;
      return [...curr, id];
    });
  };

  const trimmedPrompt = prompt.trim();
  const canLaunch =
    !launching &&
    trimmedPrompt.length > 0 &&
    selected.length >= RUN_GROUP_MIN_VARIANTS &&
    selected.length <= RUN_GROUP_MAX_VARIANTS;

  const handleLaunch = () => {
    if (!canLaunch) return;
    // On success the popover stays open and flips to the progress view
    // (`group` becomes non-null); on failure `launchError` renders inline.
    void launch(trimmedPrompt, selected);
  };

  const activeCount = group && !expired
    ? group.variants.filter((variant) => !TERMINAL_STATUSES.has(variant.status)).length
    : 0;

  return (
    <div className={styles.wrap} ref={wrapRef} data-testid="run-group-compare">
      <Button
        variant="subtle"
        className={styles.trigger}
        data-testid="run-group-compare-trigger"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen((curr) => !curr)}
        title={t('runGroup.compareAgents')}
      >
        <Icon name="fork" size={14} />
        <span>{t('runGroup.compareAgents')}</span>
        {activeCount > 0 ? (
          <span className={styles.activeBadge} data-testid="run-group-active-badge">
            {activeCount}
          </span>
        ) : null}
      </Button>

      {open ? (
        <div
          className={styles.panel}
          role="dialog"
          aria-label={t('runGroup.compareAgents')}
          data-testid="run-group-compare-panel"
        >
          {group ? (
            <>
              <div className={styles.panelHeader}>
                <span className={styles.panelTitle}>{t('runGroup.compareAgents')}</span>
                <Button
                  size="icon"
                  variant="ghost"
                  aria-label={t('common.close')}
                  data-testid="run-group-dismiss"
                  onClick={() => {
                    dismiss();
                    setOpen(false);
                  }}
                >
                  <Icon name="close" size={13} />
                </Button>
              </div>
              {expired ? (
                <div className={styles.expired} role="status" data-testid="run-group-expired">
                  {t('runGroup.expired')}
                </div>
              ) : null}
              <ul className={styles.variants}>
                {group.variants.map((variant) => {
                  const active =
                    !expired && !TERMINAL_STATUSES.has(variant.status);
                  return (
                    <li key={variant.runId} className={styles.variant}>
                      <AgentIcon id={variant.agentId} size={16} />
                      <span className={styles.variantText}>
                        <span className={styles.variantName}>
                          {agentDisplayName(variant.agentId) ?? variant.agentId}
                        </span>
                        <span className={styles.variantModel}>
                          {variant.model ?? t('inlineSwitcher.modelDefault')}
                        </span>
                      </span>
                      <span
                        className={[styles.status, styles[`status_${variant.status}`]]
                          .filter(Boolean)
                          .join(' ')}
                        data-testid={`run-group-status-${variant.agentId}`}
                      >
                        {t(STATUS_LABEL_KEY[variant.status])}
                      </span>
                      {active ? (
                        <Button
                          size="icon"
                          variant="ghost"
                          aria-label={t('common.cancel')}
                          data-testid={`run-group-cancel-${variant.agentId}`}
                          onClick={() => cancelVariant(variant.runId)}
                        >
                          <Icon name="close" size={12} />
                        </Button>
                      ) : null}
                      <Button
                        variant="subtle"
                        className={styles.openBtn}
                        data-testid={`run-group-open-${variant.agentId}`}
                        onClick={() => onOpenConversation(variant.conversationId)}
                      >
                        {t('runGroup.open')}
                      </Button>
                    </li>
                  );
                })}
              </ul>
            </>
          ) : (
            <>
              <div className={styles.panelHeader}>
                <span className={styles.panelTitle}>{t('runGroup.compareAgents')}</span>
              </div>
              <p className={styles.hint}>{t('runGroup.pickHint')}</p>
              <div className={styles.agentList} role="group" aria-label={t('runGroup.pickHint')}>
                {installedAgents.map((agent) => {
                  const checked = selected.includes(agent.id);
                  return (
                    <label key={agent.id} className={styles.agentRow}>
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={
                          !checked && selected.length >= RUN_GROUP_MAX_VARIANTS
                        }
                        data-testid={`run-group-agent-${agent.id}`}
                        onChange={() => toggleAgent(agent.id)}
                      />
                      <AgentIcon id={agent.id} size={16} />
                      <span className={styles.agentName}>
                        {agentDisplayName(agent.id, agent.name) ?? agent.name}
                      </span>
                    </label>
                  );
                })}
              </div>
              <Textarea
                className={styles.prompt}
                rows={3}
                value={prompt}
                placeholder={t('runGroup.promptPlaceholder')}
                aria-label={t('runGroup.promptPlaceholder')}
                data-testid="run-group-prompt"
                onChange={(event) => setPrompt(event.target.value)}
              />
              {launchError ? (
                <div className={styles.error} role="alert">
                  {t('runGroup.launchFailed')} {launchError}
                </div>
              ) : null}
              <div className={styles.actions}>
                <Button
                  variant="primary"
                  disabled={!canLaunch}
                  data-testid="run-group-launch"
                  onClick={handleLaunch}
                >
                  {t('runGroup.launch')}
                </Button>
              </div>
            </>
          )}
        </div>
      ) : null}
    </div>
  );
}
