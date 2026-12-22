# Architecture

depsight is a full-stack Next.js application with the App Router, backed by PostgreSQL via Prisma, and shipped as a Docker image (multi-stage build).

## Tech stack

- **Framework:** Next.js 15 (App Router)
- **Language:** TypeScript (strict mode)
- **Database:** PostgreSQL 16 + Prisma ORM
- **Styling:** Tailwind CSS 4
- **Auth:** NextAuth v5 beta (GitHub OAuth; Dev Credentials in development builds only)
- **Deployment:** Docker (multi-stage build)

## Layers

| Layer | Location | Purpose |
|-------|----------|---------|
| Pages | `app/` | Route handlers (Server Components) |
| API | `app/api/` | REST endpoints |
| Components | `components/` | Reusable UI |
| Library | `lib/` | Business logic, auth, utilities |
| Database | `prisma/` | Schema (managed via `prisma db push`; no migrations directory) |

## Project structure

```
app/
  api/              API routes (auth, scan, license, deps, sbom, ...)
  dashboard/        Main dashboard (repo list, CVE/license/deps tabs)
  overview/         Team health overview + repo comparison
  policies/         Policy management
  settings/         Settings (UI language, API tokens, outgoing webhooks, Slack, PR scan webhook secrets)
  login/            Login page
components/         Shared UI components
lib/                Business logic (illustrative selection below)
  cve/              CVE scanner
  deps/             Dependency age scanners (npm, python, go, java, rust, php)
  license/          License scanners (npm, python, java, rust, php; Go is not covered: its modules show license UNKNOWN, see docs/features.md)
  sbom/             CycloneDX SBOM generator
  policy/           Policy engine
  overview/         Team health aggregation
  cron/             Scheduled auto-scan
  export/           Repository export bundle
  pr/               PR scan and webhook security
  alerts/           Notifications (outgoing webhooks, Slack)
  scan/             Per-scanner freshness and degraded runs
  ci/               GitHub Actions sync and CI analytics
prisma/             Database schema
docker/             Docker entrypoints
mcp/                MCP server (separate npm package)
scripts/            Token minting, CI helpers
```

## Data flow

depsight has four entry points: the browser (Server Components and API routes under a NextAuth session), `dsat_` token clients such as the MCP server or a CI job (API routes with a `dsat_` Bearer token), GitHub's `pull_request` webhook (`POST /api/webhooks/github`, verified by a per-repository HMAC secret) and the auto-scan cron, which `instrumentation.ts` starts with the server. The cron syncs every user's repositories and CI runs and runs the three scanners for repositories that are due; API routes run the same scanners on demand. The PR scan (started by the webhook or by `POST /api/pr-scan`) reads Dependabot alerts and posts the PR comment. Everything is stored in PostgreSQL through Prisma.

The first diagram shows the entry points and what each one calls:

```mermaid
flowchart TD
  Browser -->|session| SC["Server Components (app/)"]
  Browser -->|session| API["API routes (app/api/)"]
  MCP["dsat_ token clients<br/>(depsight-mcp, CI jobs, scripts)"] -->|"Bearer dsat_ token"| API
  INST["instrumentation.ts"] --> CRON["auto-scan cron (lib/cron/)"]
  GHWH["GitHub pull_request webhook"] -->|"HMAC signature"| WH["POST /api/webhooks/github"]
  SC --> DB[("PostgreSQL via Prisma")]
  API --> DB
  API --> SCN["CVE, license and dependency-age scanners"]
  CRON --> SCN
  SCN --> DB
  WH --> PR["PR scan (lib/pr/)"]
  API --> PR
  PR -->|"scan baseline"| DB
  WH -->|"candidate rows,<br/>visibility refresh"| DB
  CRON -->|"users, due repos,<br/>lastScanAttemptAt"| DB
  WH -->|"hook ranges"| META["api.github.com/meta"]
  API -->|"repo list and sync,<br/>CI sync, Dependabot"| GH["GitHub API"]
  CRON -->|"repo sync, CI sync"| GH
  PR -->|"Dependabot alerts,<br/>PR comment"| GH
```

The second diagram shows what the scanners read and where their results are sent. The CVE scanner reads Dependabot alerts and manifests from GitHub, queries OSV and, for PHP packages, asks the Packagist advisory API; the license and dependency-age scanners read manifests from GitHub and look packages up in the package registries. After a CVE scan the notifier sends the scan's CRITICAL and HIGH advisories to outgoing webhooks (`cve.critical`, `cve.high`) and posts to Slack when the configured minimum severity is reached. After every scan the post-scan hooks evaluate the user's policies and send `scan.completed`.

```mermaid
flowchart TD
  OSV["api.osv.dev"] -->|advisories| CVE["CVE scanner (lib/cve/)"]
  PKG["packagist.org advisory API"] -->|"advisories (PHP)"| CVE
  GH["GitHub API"] -->|"Dependabot alerts, manifests"| CVE
  GH -->|manifests| LIC["license scanner (lib/license/)"]
  REG["package registries"] -->|"license metadata"| LIC
  GH ---->|manifests| DEPS["dependency-age scanner (lib/deps/)"]
  REG -->|"versions, release dates"| DEPS
  CVE -->|"advisories of the scan"| NOTIFY["notifier (lib/alerts/notifier.ts)"]
  CVE --> POST["post-scan hooks (lib/alerts/post-scan.ts)"]
  LIC --> POST
  DEPS --> POST
  POST -->|"policy violations, scan.completed"| NOTIFY
  NOTIFY -->|"cve.critical, cve.high, scan.completed"| OUT["outgoing webhooks"]
  NOTIFY -->|"CVE alert"| SLACK["Slack"]
```

Credentials per external system:

- **GitHub API:** the stored GitHub OAuth token of the user who tracks the repository (for an API route, the signed-in or token-holding user; for the cron, each user in turn; for the PR scan webhook, the user whose secret verified the delivery).
- **api.osv.dev, the Packagist advisory API and the package registries:** none.
- **MCP server to depsight:** a `dsat_` Bearer token.
- **GitHub webhook to depsight:** the per-repository HMAC secret, see [GitHub pull-request webhook](api.md#github-pull-request-webhook).

The hosts the app needs outbound access to are listed in [Network access](configuration.md#network-access).

## Security model

- **GitHub sign-in** requests the scopes `repo`, `user:email` and `read:org` (`lib/auth.ts`). `repo` is needed to read manifests and Dependabot alerts of private repositories, post PR scan comments and enable Dependabot alerts.
- **Credentials at rest:**
  - GitHub OAuth token (`User.githubToken`): stored in plaintext, written at every sign-in. The auto-scan cron uses it for every user who has one (`lib/cron/auto-scan.ts`). The browser session (`GET /api/auth/session`) carries the user id and login only, never this token; server code reads it from the `User` row (`getSessionGitHubToken` in `lib/auth-api.ts`).
  - `dsat_` API tokens (`ApiToken.token`): only the lowercase hex SHA-256 of the token is stored (`lib/api-token.ts`); every request hashes the presented Bearer token and matches the digest (`lib/auth-api.ts`), so a database dump holds no usable token. The raw value is shown once, when the token is minted. They never expire; a token is revoked in Settings or with `DELETE /api/tokens/[id]`.
  - PR scan webhook secrets (`Repo.webhookSecretEnc`): sealed with AES-256-GCM under a key derived from `WEBHOOK_SECRET_KEY`, or from `NEXTAUTH_SECRET` when that is unset (`lib/pr/webhook-secret.ts`).
  - Outgoing webhook signing secrets (`WebhookConfig.secret`): stored in plaintext. No route returns them: `GET`, `POST` and `PATCH` on `/api/webhooks` answer with the same fields, without the secret.
- **API token scopes:** a `dsat_` token carries `READ` or `WRITE` (see [API reference](api.md)). Token management (`/api/tokens`) is session-only, so a token cannot mint, list or revoke tokens.
- **Per-user data:** repositories, scans, policies, tokens, webhooks and Slack settings belong to one user, and the routes look them up by the caller's user id (for example `evaluatePolicies` in `lib/policy/engine.ts`). There are no teams or roles.
- **Outgoing URLs:** outgoing webhook and Slack URLs must be public `http(s)` targets. They are checked when they are saved and again at every delivery (`lib/net/safe-fetch.ts`), which also stops a response over 1 MiB or a request (host name lookup included) that takes longer than 15 seconds. At most 2 host name lookups for user-configured hosts are in flight at once (one process-wide counter, shared by the app server and the separately bundled cron path), so a slow resolver cannot fill the libuv threadpool; one user's alert deliveries hold at most 1 of those 2 slots and at most 32 of the 64 places in the wait queue (both counted across every concurrent notification of that user in the process), so a user whose hosts never answer cannot take both slots or fill the queue on its own (two or more such users at their share can still fill it while holding both slots, and other users' deliveries are then refused with `dns_busy`; a user with more than 33 deliveries waiting for a lookup at the same moment loses the excess, with a `dns_busy` log line); a further check on the save routes is refused at once and those routes answer it with a clear `400`, while an alert delivery waits for a slot in a FIFO queue within its own 15 second budget and a delivery that fails before an answer (a limit, an SSRF block or a network error) is logged with the destination host and the error kind only; a non-2xx answer is not logged.
- **Dev Login:** a development build (`NODE_ENV=development`) adds a Dev Login that signs anyone in as any username without a password and creates that user. A development instance must therefore never be reachable from outside.
