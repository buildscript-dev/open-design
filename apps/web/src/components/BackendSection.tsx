// Settings → Backend: connect a Supabase project to an Open Design project
// (Lovable-style backend integration). The daemon stores the connection in
// its credential state dir and injects url + anon key into agent runs; this
// UI only ever sees redacted state (url + boolean key flags), so nothing
// secret round-trips through the browser.

import { useCallback, useEffect, useState } from 'react';
import type {
  BackendConnectionResponse,
  BackendMigrationRecord,
  BackendOrg,
} from '@open-design/contracts';
import type { Project } from '../types';
import {
  clearBackendConnection,
  connectBackendOAuth,
  fetchBackendConnection,
  fetchBackendMigrations,
  fetchBackendOrgs,
  provisionBackend,
  saveBackendConnection,
  testBackendConnection,
} from '../providers/daemon';
import { listProjects } from '../state/projects';
import { useT } from '../i18n';

export function BackendSection() {
  const t = useT();
  const [projects, setProjects] = useState<Project[]>([]);
  const [projectId, setProjectId] = useState('');
  const [connection, setConnection] = useState<BackendConnectionResponse | null>(null);
  const [url, setUrl] = useState('');
  const [anonKey, setAnonKey] = useState('');
  const [serviceRoleKey, setServiceRoleKey] = useState('');
  const [accessToken, setAccessToken] = useState('');
  const [projectRef, setProjectRef] = useState('');
  const [migrations, setMigrations] = useState<BackendMigrationRecord[]>([]);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // OAuth connect + provision
  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  const [redirectHint, setRedirectHint] = useState<string | null>(null);
  const [orgs, setOrgs] = useState<BackendOrg[]>([]);
  const [provisionMode, setProvisionMode] = useState<'create' | 'link'>('create');
  const [newName, setNewName] = useState('');
  const [newRegion, setNewRegion] = useState('us-east-1');
  const [newDbPass, setNewDbPass] = useState('');
  const [linkRef, setLinkRef] = useState('');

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

  const refreshConnection = useCallback(async (id: string) => {
    if (!id) {
      setConnection(null);
      setMigrations([]);
      return;
    }
    const next = await fetchBackendConnection(id);
    setConnection(next);
    setUrl(next?.url ?? '');
    setAnonKey('');
    setServiceRoleKey('');
    setAccessToken('');
    setProjectRef(next?.projectRef ?? '');
    setMigrations(await fetchBackendMigrations(id));
  }, []);

  useEffect(() => {
    setStatus(null);
    setError(null);
    void refreshConnection(projectId);
  }, [projectId, refreshConnection]);

  async function handleSave() {
    setBusy(true);
    setStatus(null);
    setError(null);
    try {
      const saved = await saveBackendConnection(projectId, {
        provider: 'supabase',
        url,
        ...(anonKey.trim() ? { anonKey: anonKey.trim() } : {}),
        ...(serviceRoleKey.trim() ? { serviceRoleKey: serviceRoleKey.trim() } : {}),
        ...(accessToken.trim() ? { accessToken: accessToken.trim() } : {}),
        ...(projectRef.trim() ? { projectRef: projectRef.trim() } : {}),
      });
      setConnection(saved);
      setUrl(saved.url);
      setAnonKey('');
      setServiceRoleKey('');
      setAccessToken('');
      setProjectRef(saved.projectRef);
      setStatus(t('settings.backendSaved'));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleTest() {
    setBusy(true);
    setStatus(null);
    setError(null);
    try {
      const result = await testBackendConnection(projectId);
      if (result.ok) {
        setStatus(t('settings.backendTestOk', { status: result.status ?? 200 }));
      } else {
        setError(`${t('settings.backendTestFailed')}${result.message ? `: ${result.message}` : ''}`);
      }
    } finally {
      setBusy(false);
    }
  }

  async function handleDisconnect() {
    setBusy(true);
    setStatus(null);
    setError(null);
    try {
      const cleared = await clearBackendConnection(projectId);
      setConnection(cleared);
      setUrl('');
      setAnonKey('');
      setServiceRoleKey('');
      setAccessToken('');
      setProjectRef('');
      setMigrations([]);
      setStatus(t('settings.backendCleared'));
    } finally {
      setBusy(false);
    }
  }

  // Register the user's OAuth app, start the flow, and open the authorize URL.
  async function handleConnectOAuth() {
    setBusy(true);
    setStatus(null);
    setError(null);
    setRedirectHint(null);
    try {
      const start = await connectBackendOAuth(projectId, {
        clientId: clientId.trim(),
        ...(clientSecret.trim() ? { clientSecret: clientSecret.trim() } : {}),
      });
      setRedirectHint(start.redirectUri);
      window.open(start.authorizeUrl, '_blank', 'noopener');
      setStatus(t('settings.backendOAuthOpened'));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleLoadOrgs() {
    setBusy(true);
    setError(null);
    try {
      const next = await fetchBackendOrgs(projectId);
      setOrgs(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleProvision() {
    setBusy(true);
    setStatus(null);
    setError(null);
    try {
      const result =
        provisionMode === 'link'
          ? await provisionBackend(projectId, { mode: 'link', projectRef: linkRef.trim() })
          : await provisionBackend(projectId, {
              mode: 'create',
              organizationId: orgs[0]?.id,
              name: newName.trim(),
              region: newRegion.trim(),
              dbPass: newDbPass.trim(),
            });
      if (result.ok) {
        setStatus(t('settings.backendProvisionDone', { ref: result.projectRef ?? '' }));
        await refreshConnection(projectId);
      } else {
        setError(result.error ?? t('settings.backendProvisionFailed'));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  const connected = Boolean(connection?.connected);
  const oauthConnected = Boolean(connection?.hasRefreshToken);

  return (
    <section className="settings-section settings-section-card backend-section">
      <div className="section-head">
        <div>
          <h3>{t('settings.backend')}</h3>
          <p className="hint">{t('settings.backendDescription')}</p>
        </div>
      </div>

      {projects.length === 0 ? (
        <p className="hint">{t('settings.backendNoProjects')}</p>
      ) : (
        <>
          <div className="settings-field">
            <label>{t('settings.backendProject')}</label>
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

          <p className={`hint backend-connection-state${connected ? ' connected' : ''}`}>
            {connected ? t('settings.backendConnected') : t('settings.backendNotConnected')}
          </p>

          {/* One-click OAuth connect + provision (Lovable-style). */}
          <div className="settings-field backend-oauth">
            <label>{t('settings.backendOAuthTitle')}</label>
            <small className="hint">{t('settings.backendOAuthHint')}</small>
            {oauthConnected ? (
              <p className="hint connected">{t('settings.backendOAuthConnected')}</p>
            ) : (
              <>
                <input
                  type="text"
                  value={clientId}
                  autoComplete="off"
                  placeholder={t('settings.backendOAuthClientId')}
                  onChange={(event) => setClientId(event.target.value)}
                  disabled={busy}
                />
                <input
                  type="password"
                  value={clientSecret}
                  autoComplete="off"
                  placeholder={connection?.hasOAuthApp ? '••••••••' : t('settings.backendOAuthClientSecret')}
                  onChange={(event) => setClientSecret(event.target.value)}
                  disabled={busy}
                />
                <button
                  type="button"
                  className="icon-btn"
                  onClick={() => void handleConnectOAuth()}
                  disabled={busy || !projectId || !clientId.trim()}
                >
                  {t('settings.backendOAuthConnect')}
                </button>
                {redirectHint ? (
                  <small className="hint">
                    {t('settings.backendOAuthRedirectHint')} <code>{redirectHint}</code>
                  </small>
                ) : null}
              </>
            )}
          </div>

          {oauthConnected ? (
            <div className="settings-field backend-provision">
              <label>{t('settings.backendProvisionTitle')}</label>
              <div className="settings-actions">
                <button
                  type="button"
                  className={`icon-btn${provisionMode === 'create' ? ' active' : ''}`}
                  onClick={() => setProvisionMode('create')}
                  disabled={busy}
                >
                  {t('settings.backendProvisionCreate')}
                </button>
                <button
                  type="button"
                  className={`icon-btn${provisionMode === 'link' ? ' active' : ''}`}
                  onClick={() => setProvisionMode('link')}
                  disabled={busy}
                >
                  {t('settings.backendProvisionLink')}
                </button>
              </div>
              {provisionMode === 'create' ? (
                <>
                  {orgs.length === 0 ? (
                    <button type="button" className="icon-btn" onClick={() => void handleLoadOrgs()} disabled={busy}>
                      {t('settings.backendProvisionLoadOrgs')}
                    </button>
                  ) : (
                    <small className="hint">{orgs[0]?.name}</small>
                  )}
                  <input
                    type="text"
                    value={newName}
                    placeholder={t('settings.backendProvisionName')}
                    onChange={(event) => setNewName(event.target.value)}
                    disabled={busy}
                  />
                  <input
                    type="text"
                    value={newRegion}
                    placeholder={t('settings.backendProvisionRegion')}
                    onChange={(event) => setNewRegion(event.target.value)}
                    disabled={busy}
                  />
                  <input
                    type="password"
                    value={newDbPass}
                    autoComplete="off"
                    placeholder={t('settings.backendProvisionDbPass')}
                    onChange={(event) => setNewDbPass(event.target.value)}
                    disabled={busy}
                  />
                </>
              ) : (
                <input
                  type="text"
                  value={linkRef}
                  placeholder={t('settings.backendProjectRef')}
                  onChange={(event) => setLinkRef(event.target.value)}
                  disabled={busy}
                />
              )}
              <button
                type="button"
                className="icon-btn"
                onClick={() => void handleProvision()}
                disabled={
                  busy ||
                  (provisionMode === 'create'
                    ? !newName.trim() || !newDbPass.trim() || orgs.length === 0
                    : !linkRef.trim())
                }
              >
                {t('settings.backendProvisionSubmit')}
              </button>
            </div>
          ) : null}

          <div className="settings-field">
            <label>{t('settings.backendUrl')}</label>
            <input
              type="url"
              value={url}
              placeholder="https://your-project.supabase.co"
              onChange={(event) => setUrl(event.target.value)}
              disabled={busy}
            />
          </div>

          <div className="settings-field">
            <label>{t('settings.backendAnonKey')}</label>
            <input
              type="password"
              value={anonKey}
              autoComplete="off"
              placeholder={connection?.hasAnonKey ? '••••••••' : ''}
              onChange={(event) => setAnonKey(event.target.value)}
              disabled={busy}
            />
            {connection?.hasAnonKey ? (
              <small className="hint">{t('settings.backendAnonKeySaved')}</small>
            ) : null}
          </div>

          <div className="settings-field">
            <label>{t('settings.backendServiceRoleKey')}</label>
            <input
              type="password"
              value={serviceRoleKey}
              autoComplete="off"
              placeholder={connection?.hasServiceRoleKey ? '••••••••' : ''}
              onChange={(event) => setServiceRoleKey(event.target.value)}
              disabled={busy}
            />
            <small className="hint">{t('settings.backendServiceRoleKeyHint')}</small>
          </div>

          <div className="settings-field">
            <label>{t('settings.backendProjectRef')}</label>
            <input
              type="text"
              value={projectRef}
              autoComplete="off"
              placeholder="xyzcompany"
              onChange={(event) => setProjectRef(event.target.value)}
              disabled={busy}
            />
          </div>

          <div className="settings-field">
            <label>{t('settings.backendAccessToken')}</label>
            <input
              type="password"
              value={accessToken}
              autoComplete="off"
              placeholder={connection?.hasAccessToken ? '••••••••' : ''}
              onChange={(event) => setAccessToken(event.target.value)}
              disabled={busy}
            />
            <small className="hint">{t('settings.backendAccessTokenHint')}</small>
          </div>

          <div className="settings-actions">
            <button
              type="button"
              className="icon-btn"
              onClick={() => void handleSave()}
              disabled={busy || !projectId || !url.trim() || (!anonKey.trim() && !connection?.hasAnonKey)}
            >
              {t('settings.backendSave')}
            </button>
            <button
              type="button"
              className="icon-btn"
              onClick={() => void handleTest()}
              disabled={busy || !connected}
            >
              {t('settings.backendTest')}
            </button>
            <button
              type="button"
              className="icon-btn danger"
              onClick={() => void handleDisconnect()}
              disabled={busy || (!connected && !connection?.hasServiceRoleKey)}
            >
              {t('settings.backendDisconnect')}
            </button>
          </div>

          {status ? <p className="settings-rescan-status">{status}</p> : null}
          {error ? <p className="settings-rescan-status error">{error}</p> : null}

          <div className="settings-field backend-migrations">
            <label>{t('settings.backendMigrations')}</label>
            {migrations.length === 0 ? (
              <p className="hint">{t('settings.backendMigrationsEmpty')}</p>
            ) : (
              <ul className="hint">
                {[...migrations].reverse().map((entry) => (
                  <li key={`${entry.timestamp}-${entry.sqlHash}`}>
                    {new Date(entry.timestamp).toLocaleString()}
                    {' — '}
                    {entry.name || entry.sqlHash.slice(0, 12)}
                    {' — '}
                    {entry.ok ? t('settings.backendMigrationOk') : t('settings.backendMigrationFailed')}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </>
      )}
    </section>
  );
}
