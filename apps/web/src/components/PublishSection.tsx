// Settings → Publishing: connect a Google Play service account to an Open
// Design project so `od publish android` (and the play-publish skill) can
// upload release bundles. The daemon stores the config in its credential
// state dir; this UI only ever sees redacted state (package name + boolean
// hasServiceAccount flag), so the key never round-trips through the browser.
//
// The one-time Play Console steps that Google keeps manual (create the app
// entry, content rating, data safety, privacy policy, linking the service
// account) are rendered as a static checklist below the form.

import { useCallback, useEffect, useState, type CSSProperties } from 'react';
import {
  PLAY_TRACKS,
  type PlayPublishConfigResponse,
  type PlayPublishResponse,
  type PlayTrack,
} from '@open-design/contracts';
import type { Project } from '../types';
import {
  clearPlayPublishConfig,
  fetchPlayPublishConfig,
  runPlayPublish,
  savePlayPublishConfig,
} from '../providers/daemon';
import { listProjects } from '../state/projects';
import { useT } from '../i18n';

export function PublishSection() {
  const t = useT();
  const [projects, setProjects] = useState<Project[]>([]);
  const [projectId, setProjectId] = useState('');
  const [config, setConfig] = useState<PlayPublishConfigResponse | null>(null);
  const [packageName, setPackageName] = useState('');
  const [serviceAccountJson, setServiceAccountJson] = useState('');
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [track, setTrack] = useState<PlayTrack>('internal');
  const [publishResult, setPublishResult] = useState<PlayPublishResponse | null>(null);

  useEffect(() => {
    let cancelled = false;
    void listProjects().then((next) => {
      if (cancelled) return;
      setProjects(next);
      setProjectId((current) => current || next[0]?.id || '');
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const refreshConfig = useCallback(async (id: string) => {
    if (!id) {
      setConfig(null);
      return;
    }
    const next = await fetchPlayPublishConfig(id);
    setConfig(next);
    setPackageName(next?.packageName ?? '');
    setServiceAccountJson('');
  }, []);

  useEffect(() => {
    setStatus(null);
    setError(null);
    void refreshConfig(projectId);
  }, [projectId, refreshConfig]);

  async function handleSave() {
    setBusy(true);
    setStatus(null);
    setError(null);
    try {
      const saved = await savePlayPublishConfig(projectId, {
        packageName: packageName.trim(),
        ...(serviceAccountJson.trim() ? { serviceAccountJson: serviceAccountJson.trim() } : {}),
      });
      setConfig(saved);
      setPackageName(saved.packageName);
      setServiceAccountJson('');
      setStatus(t('settings.publishSaved'));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleClear() {
    setBusy(true);
    setStatus(null);
    setError(null);
    try {
      const cleared = await clearPlayPublishConfig(projectId);
      setConfig(cleared);
      setPackageName('');
      setServiceAccountJson('');
      setStatus(t('settings.publishCleared'));
    } finally {
      setBusy(false);
    }
  }

  // Validate (dry run) or publish. aabPath is omitted — the daemon finds the
  // release bundle in the project workspace. Production requires a confirm.
  async function runPublish(validateOnly: boolean) {
    if (!validateOnly && track === 'production') {
      // eslint-disable-next-line no-alert
      if (!window.confirm(t('settings.publishProductionConfirm'))) return;
    }
    setBusy(true);
    setStatus(null);
    setError(null);
    setPublishResult(null);
    try {
      const result = await runPlayPublish(projectId, { track }, validateOnly);
      setPublishResult(result);
      if (result.ok) {
        setStatus(validateOnly ? t('settings.publishValidateOk') : t('settings.publishDone', { track }));
      } else {
        setError(result.error ?? t('settings.publishFailed'));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  const connected = Boolean(config?.connected);

  return (
    <section className="settings-section settings-section-card publish-section">
      <div className="section-head">
        <div>
          <h3>{t('settings.publishing')}</h3>
          <p className="hint">{t('settings.publishingDescription')}</p>
        </div>
      </div>

      {projects.length === 0 ? (
        <p className="hint">{t('settings.publishNoProjects')}</p>
      ) : (
        <>
          <div className="settings-field">
            <label>{t('settings.publishProject')}</label>
            <select
              value={projectId}
              onChange={(event) => setProjectId(event.target.value)}
              disabled={busy}
            >
              {projects.map((project) => (
                <option key={project.id} value={project.id}>
                  {project.name || project.id}
                </option>
              ))}
            </select>
          </div>

          <p className={`hint publish-connection-state${connected ? ' connected' : ''}`}>
            {connected ? t('settings.publishConnected') : t('settings.publishNotConnected')}
          </p>

          <div className="settings-field">
            <label>{t('settings.publishPackageName')}</label>
            <input
              type="text"
              value={packageName}
              autoComplete="off"
              placeholder="com.example.app"
              onChange={(event) => setPackageName(event.target.value)}
              disabled={busy}
            />
          </div>

          <div className="settings-field">
            <label>{t('settings.publishServiceAccount')}</label>
            <textarea
              value={serviceAccountJson}
              autoComplete="off"
              spellCheck={false}
              rows={4}
              // Secret input: masked like a password field so a pasted key
              // is not readable over the user's shoulder.
              style={{ WebkitTextSecurity: 'disc' } as CSSProperties}
              placeholder={config?.hasServiceAccount ? '••••••••' : '{ "type": "service_account", ... }'}
              onChange={(event) => setServiceAccountJson(event.target.value)}
              disabled={busy}
            />
            <small className="hint">
              {config?.hasServiceAccount
                ? t('settings.publishServiceAccountSaved')
                : t('settings.publishServiceAccountHint')}
            </small>
          </div>

          <div className="settings-actions">
            <button
              type="button"
              className="icon-btn"
              onClick={() => void handleSave()}
              disabled={busy || !projectId || !packageName.trim()
                || (!serviceAccountJson.trim() && !config?.hasServiceAccount)}
            >
              {t('settings.publishSave')}
            </button>
            <button
              type="button"
              className="icon-btn danger"
              onClick={() => void handleClear()}
              disabled={busy || (!connected && !config?.packageName)}
            >
              {t('settings.publishClear')}
            </button>
          </div>

          {/* Publish now: pick a track, dry-run validate, then publish. The
              daemon resolves the AAB from the project workspace. */}
          {connected ? (
            <div className="settings-field publish-run">
              <label>{t('settings.publishTrack')}</label>
              <select
                value={track}
                onChange={(event) => setTrack(event.target.value as PlayTrack)}
                disabled={busy}
              >
                {PLAY_TRACKS.map((tr) => (
                  <option key={tr} value={tr}>
                    {tr}
                  </option>
                ))}
              </select>
              <div className="settings-actions">
                <button type="button" className="icon-btn" onClick={() => void runPublish(true)} disabled={busy}>
                  {t('settings.publishValidate')}
                </button>
                <button
                  type="button"
                  className={`icon-btn${track === 'production' ? ' danger' : ''}`}
                  onClick={() => void runPublish(false)}
                  disabled={busy}
                >
                  {t('settings.publishNow')}
                </button>
              </div>
              {publishResult ? (
                <ul className="hint publish-steps">
                  {publishResult.steps.map((step) => (
                    <li key={step.step}>
                      {step.ok ? '✓' : '✗'} {step.step}
                      {step.detail ? ` — ${step.detail}` : ''}
                    </li>
                  ))}
                </ul>
              ) : null}
            </div>
          ) : null}

          {status ? <p className="settings-rescan-status">{status}</p> : null}
          {error ? <p className="settings-rescan-status error">{error}</p> : null}

          <div className="settings-field publish-checklist">
            <label>{t('settings.publishChecklist')}</label>
            <p className="hint">{t('settings.publishChecklistIntro')}</p>
            <ol className="hint">
              <li>{t('settings.publishChecklistCreateApp')}</li>
              <li>{t('settings.publishChecklistContentRating')}</li>
              <li>{t('settings.publishChecklistDataSafety')}</li>
              <li>{t('settings.publishChecklistPrivacyPolicy')}</li>
              <li>{t('settings.publishChecklistLinkServiceAccount')}</li>
            </ol>
          </div>
        </>
      )}
    </section>
  );
}
