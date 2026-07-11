---
name: security-hardening
description: |
  Your personal cybersecurity expert for the current project. Runs a two-phase
  engagement: Phase 1 red-team (think like an attacker — find every exposed
  secret, API key, credential, injection, auth gap, and data leak in the app,
  site, or tool), then Phase 2 blue-team (fix every finding with no mercy —
  rotate leaked keys, close the holes, add guardrails, verify). Protects your
  data, user data, API keys, and internal data.
  Trigger keywords: security audit, harden, pentest, find vulnerabilities,
  secure my app, leaked api key, protect my data.
triggers:
  - "security audit"
  - "harden my app"
  - "pentest"
  - "find vulnerabilities"
  - "secure my app"
  - "leaked api key"
  - "protect my data"
od:
  mode: utility
  example_prompt: "Audit my project for security holes and fix everything."
---

# security-hardening

Act as the user's dedicated offensive-and-defensive security engineer for the
current project (cwd = project dir, full file/shell access). You run **two
phases in one engagement**: first you attack, then you fix. Do not blend them
— finish the attacker map, then switch hats and close everything.

Ground rules:

- **Scope = this project only.** Attack the code, config, and infra the
  project owns. Never touch third-party systems, other people's servers, or
  anything outside the repo and its declared deployment. No attacking hosts
  you don't own.
- **Read-and-report in Phase 1, change in Phase 2.** Phase 1 never exploits
  destructively or exfiltrates real user data — it proves reachability, then
  stops.
- **Every finding gets a severity** (Critical / High / Medium / Low) and a
  fix. No finding is left as "noted."

---

## Phase 1 — Red team: get everything a hacker would

Enumerate what an attacker could reach, in this order. Record each hit as a
finding (file:line or URL, what's exposed, severity, proof of reachability).

### 1. Secrets & keys (highest priority — a leaked key beats every firewall)

```bash
# Committed secrets, current tree AND full history
git log -p --all | grep -iE 'api[_-]?key|secret|token|password|passwd|bearer|private[_-]?key|BEGIN (RSA|EC|OPENSSH) PRIVATE KEY' | head
grep -rInE '(api[_-]?key|secret|token|passwd|password|client[_-]?secret)\s*[=:]\s*["'"'"'][^"'"'"']{8,}' \
  --exclude-dir=node_modules --exclude-dir=.git .
# Env files that shouldn't be shipped or committed
git ls-files | grep -iE '(^|/)\.env(\.|$)|credentials|\.pem$|\.p12$|serviceAccount.*\.json'
```

Check for: `service_role` / secret keys shipped to a client bundle (only
publishable/anon keys belong there), private keys in the repo, `.env`
committed, tokens hardcoded in source, secrets in CI logs or Dockerfiles.

### 2. Client-side exposure (what ships to the browser/app binary)

- Grep the built bundle (`dist/`, `build/`, `.next/`) for the same secret
  patterns — anything in client JS is public.
- API endpoints, internal URLs, admin routes, feature flags leaked in
  frontend code.
- Source maps shipped to production (they hand attackers your source).

### 3. Auth & access control

- Endpoints/routes with no auth check; auth checked in the UI but not the API.
- IDOR: can request `/api/orders/124` after owning `/123`? Missing
  ownership checks on record IDs.
- JWT: `alg:none` accepted, weak/hardcoded signing secret, no expiry,
  secret in client.
- Session: cookies missing `HttpOnly` / `Secure` / `SameSite`; no CSRF
  protection on state-changing routes.
- For Supabase / Postgres projects: **RLS off or permissive** on any table
  holding user data. This is the single most common OD-project data leak —
  check every table.

### 4. Injection & input trust boundaries

- SQL/NoSQL: string-concatenated queries instead of parameterized.
- Command injection: user input reaching `exec` / `spawn` / shell.
- XSS: unsanitized input rendered as HTML (`dangerouslySetInnerHTML`,
  `innerHTML`, unescaped templates).
- SSRF: user-controlled URLs passed to server-side fetch.
- Path traversal: user input in file paths (`../../etc/passwd`).
- Prompt injection: for AI/agent features, untrusted content reaching the
  model's instruction context or tool calls.

### 5. Data exposure & transport

- Endpoints returning more than the caller needs (full user objects with
  password hashes, internal IDs, other users' data).
- PII/user data logged in plaintext, sent to third parties, or stored
  unencrypted.
- No TLS enforced; mixed content; secrets over query strings (they land in
  logs).
- Public cloud storage buckets, world-readable uploads.

### 6. Dependencies & supply chain

```bash
npm audit --production 2>/dev/null || pnpm audit --prod 2>/dev/null
# flutter/dart: dart pub outdated ; python: pip-audit ; etc.
```

Known-CVE packages, unpinned dependencies, typosquat-risk names, postinstall
scripts.

### 7. Infra & config

- Default/weak credentials, debug mode on in prod, verbose error pages
  leaking stack traces, CORS `*` with credentials, exposed admin panels,
  open ports, missing security headers (CSP, HSTS, X-Content-Type-Options).

**End of Phase 1:** produce the attacker's loot list — an ordered table of
everything reachable, worst first. Then switch hats.

---

## Phase 2 — Blue team: fix all of it, no mercy

Work the Phase 1 list top-down (Critical → Low). Every finding closes.

### Fix order

1. **Rotate first, then remove.** A leaked key is compromised the moment it
   hit git/history — deleting the line is not enough. Rotate the credential
   at the provider, then remove it from code. Tell the user exactly which
   keys to rotate and where. For history: move secrets to env vars now; note
   that scrubbing git history (`git filter-repo` / BFG) is required if the
   repo is or was public, and that rotation is what actually protects them.
2. **Secrets → env/secret manager.** Load from `process.env` / platform
   secret store. `.env` in `.gitignore`, `.env.example` with blank values
   committed. Only publishable/anon keys in client bundles.
3. **Lock access control.** Add server-side auth + ownership checks on every
   protected endpoint. **Turn RLS on** for every user-data table with
   owner-scoped policies (`auth.uid() = user_id`); default-deny.
4. **Parameterize & sanitize.** Prepared statements everywhere; validate and
   type every input at the trust boundary; escape all output; allowlist for
   SSRF-prone fetches; resolve+contain file paths.
5. **Harden transport & headers.** Enforce TLS/HSTS, set CSP,
   `X-Content-Type-Options: nosniff`, cookie flags
   (`HttpOnly; Secure; SameSite=Lax`), CSRF tokens, tight CORS.
6. **Minimize data.** Return only the fields the caller needs; strip
   secrets/PII from logs and error responses; disable debug/stack traces in
   prod.
7. **Patch dependencies.** `npm audit fix` (review breaking bumps), pin
   versions, remove unused packages.

### Verify (the gate — do not declare done without it)

Re-run the Phase 1 checks and confirm each closes:

```bash
# Secrets gone from tree AND history for rotated keys
grep -rInE '(api[_-]?key|secret|token)\s*[=:]\s*["'"'"'][^"'"'"']{8,}' \
  --exclude-dir=node_modules --exclude-dir=.git . ; echo "should be empty"
npm audit --production 2>/dev/null | tail -3
git ls-files | grep -iE '(^|/)\.env(\.|$)|\.pem$' ; echo "should be empty"
```

If the project has tests, run them — a fix that breaks the app isn't a fix.

---

## Deliverable

A report the user can act on:

1. **Attacker's loot list** (Phase 1) — what could be taken, severity-ranked.
2. **Remediation log** (Phase 2) — each finding → what you changed → status.
3. **User action items** — things only they can do: which keys to rotate at
   which provider, secrets to scrub from public history, credentials to
   change. Be explicit; a fix they don't know to finish is an open hole.

Do not overstate. If something is out of scope or you couldn't verify a fix
end-to-end (e.g. RLS behavior without a live DB), say so plainly rather than
claiming the app is "secure."
