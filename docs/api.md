# API reference

All endpoints except `GET /api/health`, the NextAuth sign-in handlers under `/api/auth/*` and the GitHub webhook `POST /api/webhooks/github` (authenticated by its per-repository HMAC signature, see [GitHub pull-request webhook](#github-pull-request-webhook)) require authentication. Which credentials an endpoint accepts depends on the route:

- **Session or Bearer token:** `/api/scan`, `/api/license`, `/api/deps`, `/api/history`, `/api/overview`, `/api/sbom`, `/api/repos`, `/api/repos/tracked-ids`, `/api/policies`, `/api/policies/[id]`, `/api/policies/evaluate`, `/api/advisory-state`, `/api/ci/analytics/*` and `/api/ci/sync` accept either a NextAuth session (the dashboard) or an `Authorization: Bearer dsat_...` API token (headless agents such as the MCP server).
- **Session only:** `/api/export`, `/api/repos/sync`, `/api/dependabot`, `/api/dependabot/check`, `/api/dependabot/enable-all`, `/api/pr-scan`, `/api/me`, `/api/tokens` and `/api/tokens/[id]`, `/api/webhooks` and `/api/webhooks/[id]`, `/api/webhook-secrets` and `/api/webhook-secrets/[repoId]`, and `/api/slack` reject a Bearer token with 401. Token management is session-only on purpose: a `dsat_` token can never mint, list, or revoke tokens.

A Bearer `dsat_` token carries a `READ` or `WRITE` scope (`POST /api/tokens` accepts an optional `scope` body field, defaulting to `WRITE`); a `READ` token gets 403 on `POST /api/policies`, `PUT`/`DELETE /api/policies/[id]`, `POST /api/ci/sync`, `PUT`/`DELETE /api/advisory-state`, and the three scan-triggering POSTs (`/api/scan`, `/api/license`, `/api/deps`); all other Bearer-capable endpoints work with either scope. A session always has full access.

A session counts only when it carries a user id: a signed-in session whose user row no longer exists has none and is treated as no session (401 on every session-only route, and a Bearer token is then tried on the routes that accept one).

The table lists every route handler except the NextAuth handlers under `/api/auth/*` and the webhook-secret routes, which are listed under [GitHub pull-request webhook](#github-pull-request-webhook).

**Request body size.** A JSON request body over 256 KiB (1 MiB for `POST /api/dependabot/enable-all`, whose body is a list of repository ids) is refused with `413` and `{ "error": "Request body too large" }` before any work starts, whether the size is declared in `Content-Length` or counted while the body streams in. The GitHub webhook has its own 1 MiB cap, see [GitHub pull-request webhook](#github-pull-request-webhook).

**Errors.** A `500` answer from any route in the table carries a fixed `{ "error": ... }` message for that route (`{ "error": "Scan failed" }`, `{ "error": "Export failed" }`, and so on); what actually went wrong is written to the server log with the route tag and never sent to the caller. The 4xx answers keep their specific messages, including the `403`/`404` access answers of `POST /api/scan` and the SSRF refusals of `POST /api/webhooks` and `POST /api/slack`.

| Method | Endpoint | Description |
|--------|----------|-------------|
| `POST` | `/api/scan` | Trigger CVE scan for a repository (body: `{ repoId }`); the answer carries `degradedReason`, null unless a source could not be read or the scan hit the dependency entry limit or a work budget of the npm resolution; rate limited, see [Rate limits](#rate-limits) |
| `GET` | `/api/scan` | Latest completed CVE scan of a repository (`?repoId=`). Each advisory carries `state`: null while the finding is open, else `{ status: 'ACKNOWLEDGED' \| 'IGNORED', note, setBy, setAt }`. The counts and risk score include ignored findings |
| `PUT` | `/api/advisory-state` | Acknowledge or ignore one finding (body: `{ repoId, ghsaId, packageName, status: 'ACKNOWLEDGED' \| 'IGNORED', note? }`, note up to 500 characters). 404 for a repository the caller does not own or an advisory that repository never reported. Session or `WRITE` Bearer token |
| `DELETE` | `/api/advisory-state` | Clear the state of one finding, it is open again (body: `{ repoId, ghsaId, packageName }`). Idempotent. Session or `WRITE` Bearer token |
| `POST` | `/api/license` | Run license compliance check (body: `{ repoId }`); rate limited, see [Rate limits](#rate-limits) |
| `GET` | `/api/license` | License results of the latest completed license scan of a repository (`?repoId=`): `{ scanId, scannedAt, licenseCount, conflictCount, summary, licenses }`; `{ licenses: [], summary: {}, conflictCount: 0 }` while there is none |
| `GET` | `/api/deps` | Fetch the dependency list with age/outdated info of the latest dependency scan (`?repoId=`) |
| `POST` | `/api/deps` | Run the dependency age analysis for a repository (body: `{ repoId }`); rate limited, see [Rate limits](#rate-limits) |
| `GET` | `/api/history` | CVE scan history of a repository (`?repoId=&limit=`, `limit` default 30, at most 100; absent or empty means 30, and a value that is not all digits for a number of at least 1 answers 400 `limit must be a positive integer`): risk score and counts of its completed CVE scans, oldest first; with more scans than `limit`, the newest `limit` scans are returned (still oldest first). 404 for a repository the caller does not track |
| `GET` | `/api/overview` | Team health across the caller's tracked repositories: `{ repos, aggregate, topRiskyRepos, mostOutdated }`, with `riskScore`, `healthScore` and `scannerStatus` per repository (see [Scores](features.md#scores)) |
| `GET` | `/api/sbom` | Export a CycloneDX 1.4 SBOM built from the latest CVE, license and dependency scans (`?repoId=`); 404 `no_scan` until the repository has a completed scan |
| `POST` | `/api/export` | Export CVE, license and dependency results as a zip archive (body: `{ repoId, runMissingScans? }`). Without `runMissingScans: true`, a repository lacking a completed CVE, license or dependency scan answers 409 `missing_scans` with the list. With it, the missing scans run first (409 `scan_in_progress` while a CVE scan of the repository is already running); those scans are rate limited, see [Rate limits](#rate-limits) |
| `GET` | `/api/repos` | List the live GitHub repos for the authenticated user; archived repos are excluded unless `?includeArchived=true`; rate limited, see [Rate limits](#rate-limits) |
| `GET` | `/api/repos/tracked-ids` | Cheap per-tracked-repo id pair, `{ repos: [{ repoId, githubId }] }`; no team-health computation |
| `POST` | `/api/repos/sync` | Sync repositories from GitHub; archived repos are excluded and untracked; response `{ synced, removed, archived }`; rate limited, see [Rate limits](#rate-limits) |
| `GET` | `/api/policies` | List policy rules |
| `POST` | `/api/policies` | Create a policy (body: `{ name, type, severity, rule, enabled? }`; `type` one of `LICENSE_DENY`, `LICENSE_ALLOW_ONLY`, `CVE_MIN_SEVERITY`, `DEPENDENCY_MAX_AGE`, `DEPENDENCY_MIN_VERSION`; `severity` one of `CRITICAL`, `HIGH`, `MEDIUM`, `LOW`, `UNKNOWN`; `enabled` defaults to true). Answers 201 `{ policy }`. A `rule` that does not fit the type's shape returns 400; the license arrays are bounded (at most 200 entries of at most 128 characters each, 400 over the bound). Rate limited, and 409 once the caller holds 100 policies, see [Rate limits](#rate-limits) |
| `GET` | `/api/policies/[id]` | One policy, `{ policy }`; 404 if it is not the caller's |
| `PUT` | `/api/policies/[id]` | Partial update of `name`, `type`, `severity`, `rule` or `enabled`; the resulting type and rule pair is validated (400 otherwise). Answers `{ policy }`; 404 if it is not the caller's. Session or `WRITE` Bearer token |
| `DELETE` | `/api/policies/[id]` | Delete a policy; answers `{ success: true }`, 404 if it is not the caller's. Session or `WRITE` Bearer token |
| `POST` | `/api/policies/evaluate` | Evaluate the caller's enabled policies against one scan (body: `{ scanId }`); answers `{ violations, count }`. 400 without `scanId`; a scan the caller does not own answers 500. Rate limited, see [Rate limits](#rate-limits) |
| `POST` | `/api/dependabot` | Enable Dependabot alerts for a repo (body: `{ repoId }`) |
| `GET` | `/api/dependabot/check` | Check which repos have Dependabot disabled; rate limited, see [Rate limits](#rate-limits) |
| `POST` | `/api/dependabot/enable-all` | Bulk-enable Dependabot for the caller's tracked repos among the given `repoIds` (body: `{ repoIds }`); rate limited, see [Rate limits](#rate-limits) |
| `POST` | `/api/ci/sync` | Sync GitHub Actions run data into the CI Health analytics (session or `WRITE` Bearer token; optional body `{ repoId }`, omit to sync all tracked repos); rate limited, see [Rate limits](#rate-limits) |
| `GET` | `/api/ci/analytics/[repoId]` | CI analytics of one repository (`?type=fail-rate\|build-times\|flaky\|bottleneck`, default `fail-rate`; `&period=1\|7\|30` days, default and fallback 30): `{ type, period, data }`. 400 for an unknown type, 404 for a repository the caller does not own |
| `GET` | `/api/ci/analytics/cross-repo` | CI health summary across the caller's repositories (`?period=1\|7\|30`, default and fallback 30): `{ period, summaries }` |
| `GET` | `/api/tokens` | The caller's API tokens, metadata only (`id`, `name`, `scope`, `createdAt`, `lastUsedAt`, `revokedAt`), never the token value |
| `POST` | `/api/tokens` | Create a token (body: `{ name, scope? }`, `name` up to 100 characters, `scope` `READ` or `WRITE`, default `WRITE`). Answers 201 `{ token, record }`; no other endpoint returns the `dsat_` value again, the database holds only its SHA-256 hash, and the 201 is answered with `Cache-Control: no-store` so the minted token is not held by any cache. 400 for a missing or too long name or an unknown scope. Rate limited, and 409 once the caller has 50 active tokens (revoking frees room), see [Rate limits](#rate-limits) |
| `DELETE` | `/api/tokens/[id]` | Revoke a token (sets `revokedAt`); answers `{ ok: true }`, or 404 when the token is unknown, not the caller's or already revoked |
| `GET` | `/api/webhooks` | The caller's outgoing webhooks (`id`, `name`, `url`, `events`, `enabled`, `createdAt`), without the secret |
| `POST` | `/api/webhooks` | Create an outgoing webhook (body: `{ name, url, secret?, events }`, `events` from `cve.critical`, `cve.high`, `scan.completed`; `url` must be a public `http(s)` target). Answers 201 `{ webhook }` with `id`, `name`, `url`, `events`, `enabled` and `createdAt`, never the secret; 400 for a missing field, a non-public URL or an unknown event. Rate limited, and 409 once the caller holds 20 webhooks, see [Rate limits](#rate-limits). See [Outgoing webhooks](#outgoing-webhooks) |
| `PATCH` | `/api/webhooks/[id]` | Enable or disable a webhook (body: `{ enabled? }`; without `enabled` it toggles). Answers `{ webhook }` with `id`, `name`, `url`, `events`, `enabled` and `createdAt`, never the secret; 404 if it is not the caller's |
| `DELETE` | `/api/webhooks/[id]` | Delete a webhook; answers `{ success: true }`, 404 if it is not the caller's |
| `GET` | `/api/slack` | The caller's Slack configuration, `{ config }` (null when none is set) |
| `POST` | `/api/slack` | Create or replace the Slack configuration (body: `{ webhookUrl, channel?, minSeverity?, enabled? }`; `minSeverity` one of `CRITICAL`, `HIGH`, `MEDIUM`, `LOW`, default `HIGH`; `enabled` defaults to true; `webhookUrl` must be a public `http(s)` target). Answers `{ config }`. Rate limited, see [Rate limits](#rate-limits) |
| `DELETE` | `/api/slack` | Remove the Slack configuration; answers `{ success: true }` |
| `POST` | `/api/pr-scan` | Run the PR scan for one pull request and post or update its comment (body: `{ owner, repo, prNumber }`); answers `{ success, commented, newCVECount, commentUrl }`. The scan lists the open Dependabot alerts that were not in the caller's newest completed CVE scan of the repository (license and dependency scans are skipped), see [PR scan webhook](configuration.md#pr-scan-webhook-optional). 400 for a missing field or a PR number that is not a positive integer; rate limited, see [Rate limits](#rate-limits) |
| `GET` | `/api/me` | The signed-in user, `{ githubLogin, avatarUrl }` |
| `POST` | `/api/webhooks/github` | GitHub `pull_request` webhook: runs the PR scan (open Dependabot alerts not in the newest completed CVE scan, see [configuration.md](configuration.md#pr-scan-webhook-optional)) and posts or updates its comment. No session or token; authenticated by the `X-Hub-Signature-256` HMAC under the secret of the tracked repository it names, see [GitHub pull-request webhook](#github-pull-request-webhook) |
| `GET` | `/api/health` | Health check (returns service status). Public, no auth required, no rate limit (see [Rate limits](#rate-limits)). Answers `{ status, db, timestamp }`: 200 with `ok`/`ok`, 503 with `degraded`/`schema-missing` when the database answers but the `User` table is absent (schema not applied), or 503 with `degraded`/`unreachable` when the database check fails; the database error text is logged on the server and never in the body. Requests that arrive while a check runs share it, an `ok` result is reused for 5 seconds, a result that is not `ok` is never reused after its check ended, and a check still running after 10 seconds is left behind so the next request starts a new one; `timestamp` is the time of the answer, so a reused answer carries the later time. See [What one health answer costs](configuration.md#health-check-resource-limits-and-log-rotation) |

## Rate limits

`POST /api/scan`, `POST /api/license`, `POST /api/deps`, `POST /api/ci/sync`, `GET /api/repos`, `POST /api/repos/sync`, `POST /api/pr-scan`, `GET /api/dependabot/check`, `POST /api/dependabot/enable-all` and a `POST /api/export` that runs missing scans spend the owner's GitHub API quota, so they are limited per user, for a browser session and a `WRITE` Bearer token alike (a `READ` Bearer token too on `GET /api/repos`: a token of either scope spends its owner's GitHub quota there; the limit follows the user the credential resolves to, so several tokens of one user share it). `POST /api/repos/sync`, `POST /api/pr-scan`, `POST /api/export`, `GET /api/dependabot/check` and `POST /api/dependabot/enable-all` are session-only, so only the session user counts there. The limit is a fixed one-hour window per user:

| Endpoint | Limit per user and hour |
|----------|-------------------------|
| `POST /api/scan` | 300 |
| `POST /api/license` | 300 |
| `POST /api/deps` | 300 |
| `GET /api/repos` and `POST /api/repos/sync` (one shared budget) | 300 |
| `POST /api/pr-scan` | 120 |
| `POST /api/ci/sync` with a `repoId` | 300 |
| `POST /api/ci/sync` without a `repoId` (30-day sync of every tracked repo) | 12 |
| `GET /api/dependabot/check` (one GitHub request per tracked repo) | 12 |
| `POST /api/dependabot/enable-all` (one GitHub write per given tracked repo) | 12 |

Over the limit the endpoint answers `429` with a `Retry-After` header (whole seconds until the window resets) and a body `{ "error": "Rate limit exceeded", "retryAfterSeconds": <n> }`; no scan, sync, repository listing or Dependabot check/enable is started (on `POST /api/dependabot/enable-all` the limit is checked before the body is read). `POST /api/export` counts against the budget of the endpoint whose scan it would run, one call for each missing scan type (CVE: `/api/scan`, license: `/api/license`, dependencies: `/api/deps`), and only when `runMissingScans` is true and at least one scan is missing; an export of existing data, or one that stops at the 409 `missing_scans` answer, is not limited. When one of those budgets is spent the export answers `429` before it starts any scan (the budgets of the scan types checked before it have already counted that call). A request that fails authentication (401) or the write-scope check (403) does not count; every other answer counts, including a 400 for a missing `repoId` (and a 400 for a missing field on `/api/pr-scan`) and, on `/api/deps`, a 404 for a repository the caller does not own. Every row of the table is its own budget. One `GET /api/repos` call costs ceil(N/100) GitHub requests for N visible repositories, so the limit counts calls, not GitHub requests. The counters live in the app process, which matches the single-instance deployment (one `app` service); behind several instances each instance would enforce the limit separately. The 300 per hour limits sit above the dashboard's "scan all" run for an account with up to 300 tracked repositories (it calls scan, license and deps once per repository, so each endpoint sees at most 300 calls) and above a CI job that syncs one repository after every push (`/api/ci/sync` with a `repoId`).

The configuration-write and evaluation endpoints do not spend GitHub quota, but they write rows or run work per call, so they are limited per user with the same fixed one-hour window, 429 shape and 401/403 exemption:

| Endpoint | Limit per user and hour |
|----------|-------------------------|
| `POST /api/policies` | 60 |
| `POST /api/webhooks` | 60 |
| `POST /api/slack` | 60 |
| `POST /api/tokens` | 30 |
| `POST /api/policies/evaluate` | 300 |

Every row is its own budget. On top of the rate limit, the rows each user can hold are capped: 100 policies, 20 outgoing webhooks and 50 active API tokens (revoked tokens do not count, so revoking frees room). A create over the cap answers 409 with `{ "error": "A user can have at most <n> policies" }` (or `... webhooks`, `... active API tokens`) and writes nothing. The count and the insert are not one transaction, so two simultaneous creates can overshoot the cap by the in-flight requests the rate limit above allows; the rate limit is what bounds that overshoot. `POST /api/slack` replaces the caller's single configuration row (an upsert), so it has no cap, only the rate limit. The bound on how many rows one user can hold also bounds the work one evaluation or notification does: policy evaluation reads at most the 100 oldest enabled policies and webhook fan-out delivers to at most the 20 oldest enabled webhooks (older installs that already hold more rows keep working, and each such call logs one server warning naming how many rows were skipped). No route outside these tables is rate limited, and `GET /api/health` is deliberately left out of them: the container healthcheck, the deploy gate and an operator's monitor are its callers, and a `429` there reads as an outage, so the route bounds its own cost by sharing one database check instead (see its row in the endpoint table).

## GitHub pull-request webhook

`POST /api/webhooks/github` takes GitHub's `pull_request` webhook and runs the same PR scan as `POST /api/pr-scan` (the open Dependabot alerts that were not in the verified row owner's newest completed CVE scan of the repository, see [What the PR scan compares](configuration.md#pr-scan-webhook-optional)), then posts or updates its comment. Setup (secret, payload URL, events) is in [docs/configuration.md](configuration.md#pr-scan-webhook-optional). It has no session and no Bearer token: the only authentication is the HMAC-SHA256 of the raw request body, sent as `X-Hub-Signature-256: sha256=<hex>` and compared in constant time, under the webhook secret of a user who tracks the repository the payload names. The endpoint is on whenever sealing key material exists unless the operator sets `GITHUB_WEBHOOK_DISABLED=true` (then it answers `404` before reading the request), and because the secret belongs to the tracking row it does a database lookup of the repository named by the payload before the signature is verified (an indexed lookup of at most 25 rows). Without key material it answers `503`: `WEBHOOK_SECRET_KEY` or `NEXTAUTH_SECRET` is needed, and a deployment that sets only `AUTH_SECRET` has neither. A stored secret that no longer opens is logged once per process by row id, and the instance-wide `GITHUB_WEBHOOK_SECRET` is ignored with a one-time warning at the first delivery.

The diagram shows the order of the checks and the answer each step returns; the paragraphs below describe each one.

```mermaid
sequenceDiagram
  participant GH as GitHub
  participant R as POST /api/webhooks/github
  participant DB as PostgreSQL
  participant S as PR scan
  GH->>R: pull_request delivery
  Note over R: switched off: 404. No key material: 503
  Note over R: pre-verification limit: 429, body unread
  R->>R: read body (over 1 MiB: 413)
  R->>R: signature well-formed and repository named (else 401)
  R->>DB: tracked rows of that repository with a secret (at most 25)
  R->>R: HMAC against every candidate (none verifies: 401)
  R->>DB: refresh stored visibility of the verified row if it changed
  Note over R: ping or other event: 200 ignored
  Note over R: missing or malformed X-GitHub-Delivery: 400
  Note over R: other action: 200 ignored. Invalid PR number: 400
  Note over R: fork PR not opted in, or replayed delivery: 200 ignored
  Note over R: per-row, per-user or endpoint budget spent: 429
  R-)S: start scan in background
  R-->>GH: 202 accepted
  S->>GH: read open Dependabot alerts
  S->>DB: newest completed CVE scan of the verified row (baseline)
  S->>GH: post or update the PR comment
```

**Secrets.** Each tracked repository row carries its own secret, minted and rotated by its owner (session only):

| Method and path | Purpose |
|-----------------|---------|
| `GET /api/webhook-secrets` | `available` (key material for sealing is present, the same condition under which minting does not answer `503`) and the caller's tracked repositories with `configured` (a secret is stored), `usable` (it also opens under the current key material; false for a configured secret sealed under other key material or damaged, which never verifies a delivery and must be rotated), `rotatedAt` and `scanForks` (the row's own fork setting: `true`, `false` or `null` for the instance default), `private` (the stored visibility, refreshed by signed webhook deliveries and by sync, which the settings page uses to show that the opt-in is ignored on a public repository), plus `scanForksDefault` (whether `GITHUB_WEBHOOK_SCAN_FORKS` is `true`); never the secret |
| `POST /api/webhook-secrets/[repoId]` | Mint the secret, or rotate it (the old one stops verifying at once). The response `{ secret, rotatedAt, repository }` is the only time the plaintext is shown (`Cache-Control: no-store`). `404` for a repository the caller does not own, `409` for an untracked one, `503` without sealing key material, `429` over 60 calls per hour |
| `DELETE /api/webhook-secrets/[repoId]` | Remove the secret; `404` for a repository the caller does not own |
| `PATCH /api/webhook-secrets/[repoId]` | Body `{ "scanForks": true \| false \| null }`: whether the webhook scans fork pull requests for this tracked repository of the caller; `null` clears the setting so the row follows `GITHUB_WEBHOOK_SCAN_FORKS`. Answers `{ success, scanForks }`; `400` for any other body, `404` for a repository the caller does not own or that is not tracked |

**Trust model.** depsight looks up the tracked repositories named by the payload (`repository.owner.login`, `repository.name`) that have a secret, tries the signature against each candidate's secret (at most 25 rows, constant-time compare, no early exit), and acts only for the row whose secret verifies, with that user's GitHub token. A secret therefore only ever authorises scans of its own repository under its own owner: when users A and B both track a repository, a delivery signed with B's secret scans under B and never under A, and B's secret signed over a payload naming a repository only A tracks verifies against nothing. There is no instance-wide secret. Unsigned, wrongly signed, unknown-repository, untracked-repository and no-secret deliveries all get the same `401`, so the status and body do not reveal which repositories are tracked. The response time can still differ: a delivery for a tracked repository costs one HMAC per candidate row, an unknown one costs a single HMAC, so a caller measuring latency can tell a tracked repository from an untracked one (a residual; the 401 itself says nothing). On a public repository the comment is public, and GitHub sends the `opened` and `synchronize` deliveries for fork pull requests too, so depsight ignores them (200) unless the verified repository is private and its row's owner opted in with `PATCH /api/webhook-secrets/[repoId]` or, for a row without a setting, `GITHUB_WEBHOOK_SCAN_FORKS=true` is set. The per-repository opt-in is ignored for a public repository (an explicit opt-out still holds; the instance default alone then decides). Visibility is judged from each delivery's payload (`repository.private` and `repository.visibility`), not from the stored flag, so a private repository that becomes public stops scanning forks with its next delivery; a payload without a clear visibility, or whose two fields disagree, counts as public, and an `internal` repository counts as private. The same verified delivery also refreshes the stored `private` flag of the row that verified it when the payload clearly states a different visibility (a missing, mistyped or contradictory payload never writes; an unverified or unmatched delivery never writes; a failed write is logged and does not change the answer), so `GET /api/webhook-secrets` and the settings page converge on the first signed delivery after a visibility change. Until then, or until the next sync, the stored flag can be stale, and a later redelivery or replay of an older signed delivery can set it back to the older value until the next delivery or sync (the server's fork decision is unaffected, because it reads each delivery's own payload): a repository that became public still shows Scan selectable although the server already ignores it, and one that became private shows Scan disabled (this fails safe). The setting is per tracking row: when several users track one GitHub repository, each row decides for itself, only the row whose secret verified the delivery is consulted, and one user's opt-in never makes depsight scan a fork pull request for another user's row. The fork check runs after the signature check (only a caller holding a valid secret ever sees that answer) and before the replay guard and the rate limiters (a fork delivery spends no scan budget).

| Status | When |
|--------|------|
| `202` | Verified `opened` or `synchronize` delivery from a pull request in the same repository (or from a fork when the repository is private and the verified row opted in, or when the row has no setting, or opted in on a public repository where the opt-in is ignored, and `GITHUB_WEBHOOK_SCAN_FORKS=true`); the scan runs in the background (GitHub allows a delivery 10 seconds) |
| `200` | Verified delivery that is ignored: a `ping`, any other event, any other action (including `reopened`), a pull request from a fork (unless the repository is private and the verified row opted in, or `GITHUB_WEBHOOK_SCAN_FORKS=true` applies to the row; a deleted fork with a null head repository counts as a fork, compared case-insensitively), or a replayed delivery |
| `400` | Verified delivery with an invalid pull request number or a missing or malformed `X-GitHub-Delivery` header |
| `401` | Nothing verified: missing, malformed or wrong signature (wrong length included), a body that is not JSON or names no valid repository, a repository that is not tracked or has no secret |
| `413` | Body over 1 MiB, rejected without buffering the rest |
| `404` | `GITHUB_WEBHOOK_DISABLED=true`: the endpoint is switched off and the body is not read |
| `429` | Rate limit, with a `Retry-After` header: the pre-verification limit (per client address, endpoint-wide, or the separate budget of GitHub's hook addresses; the body is not read) or one of the post-verification budgets below |
| `503` | No sealing key material (`WEBHOOK_SECRET_KEY` and `NEXTAUTH_SECRET` both unset or blank): the endpoint is disabled and scans nothing |

Only the PR number, action and head repository name of a verified payload are used (and the owner and repository name for the lookup); no URL from the payload is ever fetched. The scan uses the repository, owner and GitHub token of the verified row.

**Replay protection.** A delivery is remembered for 24 hours under its `X-GitHub-Delivery` id and, because that header is not covered by the signature, also under the SHA-256 of its body; a second delivery with either key for the same tracking row is answered `200` and ignored. The keys are scoped to the verified row, so one user cannot make another user's delivery look like a duplicate. A delivery whose scan fails is forgotten again so GitHub can redeliver it. The memory is bounded (150 000 keys, roughly 25 MB at the cap, which is two keys for each of the 3000 deliveries per hour the endpoint-wide ceiling admits, over the 25 fixed hourly windows a 24-hour memory can span; oldest dropped first) and lives in the app process: a restart clears it, and several instances would each keep their own, which matches the single-instance deployment. The cost of a miss is one repeated scan that rewrites the same PR comment, bounded by the rate limit.

**Rate limit.** Only a delivery verified against a tracked row, and not ignored as a fork, counts: 60 per tracking row (one budget per user and repository) and hour, 120 per hour for all of one user's rows together, and 3000 per hour for the whole endpoint (fixed windows, in the app process like the limits above). Rejected and ignored deliveries do not count. The scans a delivery starts spend the tracking user's own GitHub quota, which the per-row and per-user budgets already bound; the endpoint-wide figure is a ceiling that protects the server, not a scan budget. The ceiling bounds accepted deliveries (each starts a background PR scan and adds two replay-guard keys, which is where the roughly 25 MB at the cap comes from), not verification CPU: signature verification is bounded by the pre-verification limits below, not by this ceiling. It costs one JSON parse of up to 1 MiB plus up to 25 HMACs; measured on one machine, a crafted 1 MiB body (many short keys, tiny objects or deeply nested arrays) parses in roughly 10 to 30 ms (a typical payload in under 2 ms) and an HMAC costs about 0.35 ms per candidate per MiB. On an instance with open sign-in, enough accounts that each track a repository and mint a secret can still use up that ceiling together and make other users' deliveries answer `429` for the rest of the hour (a residual; the operator can restrict who may sign in). Without a well-formed signature a request costs one capped read, and with one it costs one JSON parse, one indexed lookup and at most 25 HMACs; the next paragraph bounds how many of either an unauthenticated caller can send.

**Pre-verification limits.** Before the body is read, parsed or hashed, every request counts against two fixed one-minute windows: 60 per client address and then one shared budget, 600 for the whole endpoint, or 300 when the client address is one of GitHub's hook addresses (see *GitHub's hook addresses* below). The address check comes first, so a request refused for its address spends neither shared budget. Over either one the answer is `429` with `Retry-After`, and the body is not read. Verified, unsigned and badly signed requests all count, and a request refused with `404` (switched off) or `503` (no key material) does not. Legitimate traffic is a few deliveries a minute from GitHub's hook addresses, well below both figures. The windows live in the app process, like the other limits.

*Which address.* Node gives a route handler no socket address, so the client address comes from `X-Forwarded-For`, and only from the hop a trusted reverse proxy appended: entries are counted from the right, and with `WEBHOOK_TRUSTED_PROXY_HOPS` proxies in front of the app (default `1`, the traefik of the production deployment, which is the only way to reach the app there; `docker-compose.yml`, which publishes the app without a proxy, sets `0` unless the operator sets the variable) the Nth entry from the right is the client. Entries to its left are whatever the caller wrote and are never used, so a caller behind the proxy cannot get a fresh bucket by sending its own `X-Forwarded-For`. Next.js fills a missing `X-Forwarded-For` with the socket peer before the handler runs, so a request without the header is keyed on that peer. The `unknown` bucket (60 per minute, shared) collects requests whose trusted entry is missing (fewer entries than trusted proxies) or is not a plain IP address (an IPv6 zone id such as `%eth0`, or anything longer than 45 characters, counts as not plain, so a caller cannot put long text into the limiter key). `WEBHOOK_TRUSTED_PROXY_HOPS=0` ignores the header altogether, which is right when the app is reached without a proxy: every caller then shares that one bucket, so a direct deployment is limited as a whole, not per client. With `0` no request is classified as coming from a GitHub hook address either: the `unknown` address is not an address, nothing is fetched from `api.github.com`, and every caller (a hook address written into `X-Forwarded-For` included) shares the `unknown` bucket and the endpoint-wide ceiling. A value that is not a whole number from 0 to 8 stops the server at startup (exit status 1, like an invalid `SCAN_INTERVAL_MINUTES`); should a process still run with one (the startup check bypassed), no hop is trusted at request time, which is the same as `0`, with a one-time warning.

*What still holds when the header cannot be trusted.* If the app is reachable without the proxy (for example through the published port of `docker-compose.yml` with a non-zero `WEBHOOK_TRUSTED_PROXY_HOPS`, or a proxy that does not set the header), a caller can write the trusted entry itself and get a new bucket per request. A caller that can write the trusted entry can also write a hook address into it, which moves its requests to the budget of GitHub's hook addresses (below) instead of the ceiling, so it can spend both. The bounds that remain are the two shared budgets together, 600 for the endpoint-wide ceiling plus 300 for the hook budget, which cap the pre-verification work at 900 requests a minute (at up to about 40 ms per request, the measured 10 to 30 ms to parse a crafted 1 MiB body plus up to about 9 ms for 25 HMACs, roughly 36 CPU-seconds a minute at most; the ceiling alone is 600 times 40 ms, roughly 25), the two per-address tables (one for hook addresses, one for all others), which each hold at most 10 000 windows (further addresses share one overflow bucket per table), and the request body cap of 1 MiB. The cost of that bound is availability: a caller who spoofs addresses can spend the endpoint-wide figure, and the hook budget too by claiming hook addresses, and make GitHub's deliveries answer `429` for the rest of the minute (a residual; GitHub redelivers on demand, and an operator exposed this way can set `GITHUB_WEBHOOK_DISABLED=true` or restrict the port to the proxy).

*Lost deliveries behind the proxy.* The endpoint-wide figure can be spent honestly: behind traefik a caller with ten or more source addresses can send 60 empty-body requests a minute from each, reach 600 together and make every request from a non-GitHub address answer `429` for the rest of the minute. GitHub does not redeliver a failed webhook by itself (a delivery has to be redelivered by hand or through the API from the repository's webhook settings), so a delivery refused that way is lost until someone redelivers it. The separate budget below keeps real deliveries out of that for callers the trusted hop places outside GitHub's ranges, who cannot spend it. The first request the ceiling refuses in each window writes one warning to the server log (`PR scan webhook: the endpoint-wide pre-verification limit ... was reached`), so an operator can see that requests were refused.

*GitHub's hook addresses.* A request whose trusted client address (the one chosen by the rule above, never an entry to its left) lies in the `hooks` ranges that GitHub publishes at `https://api.github.com/meta` (IPv4 and IPv6; an IPv4-mapped IPv6 address counts as the IPv4 address it wraps) is counted against a budget of its own, 300 a minute shared by all such addresses, and not against the 600 of the endpoint-wide ceiling. The classification happens before the per-address check: a hook address has its own per-address window of 60 a minute, in a table of its own (10 000 windows at most, like the general one) that only requests classified as hook addresses write to. Because the classification rests on the trusted hop (below), traffic that reaches the app through the proxy from other addresses cannot fill that table, cannot push a hook address into an overflow bucket, and cannot spend the 300. Requests from hook addresses do not count against the ceiling, so, on the same basis, a caller who exhausts the ceiling, or fills the general per-address table, does not refuse a real delivery. The budget bounds the same pre-verification work as the ceiling, so the worst case is the two figures together, 900 requests a minute (about 36 CPU-seconds at the per-request cost given above). The first request refused over it in each window writes one warning to the server log (`PR scan webhook: the pre-verification limit for GitHub's hook addresses ... was reached`). Properties that matter when relying on it:

- It rests on the trusted hop. The classification uses only the address `X-Forwarded-For` yields under `WEBHOOK_TRUSTED_PROXY_HOPS`; a hook address written into an entry to its left changes nothing. When the app is reachable without the proxy, a caller can write the trusted entry itself and claim a hook address, which moves its traffic to the 300 budget rather than the 600 one and takes real deliveries with it, just as spoofing already does for the ceiling. With `WEBHOOK_TRUSTED_PROXY_HOPS=0` the header is not read at all: no request is classified as a hook address, nothing is fetched, and all callers share the `unknown` address and the ceiling.
- It separates GitHub's infrastructure from other sources, not this instance's deliveries from everyone else's. Deliveries that any GitHub user points at this URL (for another repository, or with a wrong secret) also come from these ranges and share the hook budget and its 60-a-minute-per-address windows, so they can spend them like a real delivery can.
- The ranges are fetched lazily and cached in the app process: nothing is fetched at start-up, the first request that carries an address starts one background fetch (it does not wait for it and is counted against the ceiling), at most one fetch runs at a time with a 5-second timeout, and the cache is refreshed when it is an hour old. A fetch that fails is retried no sooner than five minutes later (one warning is logged per run of failures), and ranges that could not be refreshed for 24 hours are dropped. The response is read with a cap of 2 MiB (refused when `Content-Length` declares more, and cancelled as soon as more has arrived) before it is parsed, and an entry wider than an IPv4 /8 or an IPv6 /16 is dropped as implausible, so a `0.0.0.0/0` in the answer cannot put every address in the hook class. The app needs outbound HTTPS to `api.github.com` for this.
- Every failure ends in the single ceiling. Before the first successful fetch, after a failed one, for a response without a usable `hooks` list, and once stale ranges are dropped, every request is counted against the endpoint-wide ceiling exactly as if the budget did not exist, so the residual described above applies again until a fetch succeeds.
- A deployment whose webhooks do not come from github.com (GitHub Enterprise Server) has no matching public ranges; its deliveries stay on the ceiling.

## Outgoing webhooks

A user's outgoing webhooks (Settings, or `/api/webhooks` from a signed-in session) each subscribe to one or more of three events:

- `cve.critical` and `cve.high`: after every CVE scan that holds at least one CRITICAL or HIGH advisory, depsight sends one event, `cve.critical` when one of those advisories is CRITICAL, else `cve.high`, to the enabled webhooks subscribed to that event. A webhook subscribed only to `cve.high` therefore gets nothing for a scan that also holds a CRITICAL advisory. `newAdvisories` lists every CRITICAL and HIGH advisory of the scan, not only the ones that are new since the previous scan, so a subscriber is notified again on every CVE scan (the auto-scan cron included) while such a finding stays open.
- `scan.completed`: after every completed CVE, license and dependency scan, degraded ones included, with the policy violations of that scan.

```json
{
  "event": "cve.critical",
  "repoFullName": "owner/repo",
  "repoId": "…",
  "scanId": "…",
  "riskScore": 10,
  "newAdvisories": [
    {
      "ghsaId": "GHSA-…",
      "cveId": "CVE-…",
      "severity": "CRITICAL",
      "summary": "…",
      "packageName": "…",
      "fixedVersion": "…",
      "url": "https://…"
    }
  ],
  "scannedAt": "…"
}
```

```json
{
  "event": "scan.completed",
  "repoFullName": "owner/repo",
  "repoId": "…",
  "scanId": "…",
  "scanType": "cve",
  "summary": { "cveCount": 1, "riskScore": 10, "criticalCount": 1, "highCount": 0 },
  "policyViolations": [
    { "policyName": "…", "severity": "HIGH", "message": "…", "affectedPackages": ["…"] }
  ],
  "scannedAt": "…",
  "degradedReason": null
}
```

`scanType` is `cve`, `license` or `deps`, and `summary` follows it: `{ cveCount, riskScore, criticalCount, highCount }` for a CVE scan, `{ licenseCount, conflictCount }` for a license scan, and `{ summary: { total, upToDate, outdated, majorBehind, deprecated, unknown, outdatedPercent } }` for a dependency scan. `degradedReason` is null unless a source could not be read or the scan hit the dependency entry limit or a work budget of the npm resolution (see [Known limitations](features.md#known-limitations)). Policy violation messages are in German.

Each delivery is a `POST` with the JSON body and these headers:

- `Content-Type: application/json`
- `User-Agent: depsight/1.0`
- `X-depsight-Event: <event>`
- `X-depsight-Signature: sha256=<hex>`, only when the webhook has a secret: the HMAC-SHA256 of the raw request body under that secret. To verify, compute the same HMAC over the raw body as received and compare it in constant time.

The URL must be a public `http(s)` target: it is checked when the webhook is created and again at every delivery, and a non-public target is not called. Each event is delivered once; a failed delivery is not retried. A delivery is also bounded because the receiver is user-controlled: a response body over 1 MiB, or a request (host name lookup, connect, headers and body together) that takes longer than 15 seconds, is aborted and counts as a failed delivery.

## MCP server

For agent access, depsight ships an MCP server in [`mcp/`](../mcp/README.md) that exposes queries (CVEs, licenses, deps, policies, CI analytics), SBOM export, and a scan-trigger tool to Claude and other MCP-capable clients; read-only apart from the scan trigger.
