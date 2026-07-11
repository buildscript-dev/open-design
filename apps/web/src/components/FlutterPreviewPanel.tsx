// Live preview panel for a Flutter project. The daemon runs a managed
// `flutter run` web-server and proxies it (with the COOP/COEP headers CanvasKit
// needs); this panel just embeds the proxied URL and offers start / hot-restart
// / stop. The iPhone + Android device frames are rendered by `device_preview`
// INSIDE the Flutter build, so there is no OD-side frame here — the app arrives
// already framed, non-emulator.

import { useCallback, useEffect, useRef, useState } from 'react';
import type { FlutterPreviewResponse } from '@open-design/contracts';
import {
  getFlutterPreview,
  restartFlutterPreview,
  startFlutterPreview,
  stopFlutterPreview,
} from '../providers/daemon';
import { useT } from '../i18n';
import styles from './FlutterPreviewPanel.module.css';

export function FlutterPreviewPanel({ projectId }: { projectId: string }) {
  const t = useT();
  const [status, setStatus] = useState<FlutterPreviewResponse | null>(null);
  const [busy, setBusy] = useState(false);
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const refresh = useCallback(async () => {
    try {
      setStatus(await getFlutterPreview(projectId));
    } catch {
      /* transient — keep the last status */
    }
  }, [projectId]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // Poll while the dev server is spinning up so the iframe appears the moment
  // it is ready, then stop polling.
  useEffect(() => {
    if (status?.status === 'starting') {
      pollRef.current ??= setInterval(() => void refresh(), 2000);
    } else if (pollRef.current) {
      clearInterval(pollRef.current);
      pollRef.current = null;
    }
    return () => {
      if (pollRef.current) {
        clearInterval(pollRef.current);
        pollRef.current = null;
      }
    };
  }, [status?.status, refresh]);

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await fn();
      await refresh();
    } finally {
      setBusy(false);
    }
  };

  const state = status?.status ?? 'none';
  const ready = state === 'ready';

  return (
    <section className={styles.panel}>
      <div className={styles.bar}>
        <span className={`${styles.badge} ${styles[state] ?? ''}`}>
          {state === 'ready' && t('settings.flutterPreviewReady')}
          {state === 'starting' && t('settings.flutterPreviewStarting')}
          {state === 'error' && (status?.error || t('settings.flutterPreviewError'))}
          {(state === 'none' || state === 'stopped') && t('settings.flutterPreviewNotRunning')}
        </span>
        <div className={styles.actions}>
          {ready ? (
            <>
              <button type="button" onClick={() => void run(() => restartFlutterPreview(projectId))} disabled={busy}>
                {t('settings.flutterPreviewRestart')}
              </button>
              <button type="button" onClick={() => void run(() => stopFlutterPreview(projectId))} disabled={busy}>
                {t('settings.flutterPreviewStop')}
              </button>
            </>
          ) : (
            <button type="button" onClick={() => void run(() => startFlutterPreview(projectId))} disabled={busy || state === 'starting'}>
              {t('settings.flutterPreviewStart')}
            </button>
          )}
        </div>
      </div>
      {ready && status?.url ? (
        <iframe
          className={styles.frame}
          src={status.url}
          title={t('settings.flutterPreviewTitle')}
          // The build is cross-origin isolated via the daemon proxy; allow the
          // features CanvasKit + device_preview use.
          allow="cross-origin-isolated; accelerometer; gyroscope"
        />
      ) : null}
    </section>
  );
}
