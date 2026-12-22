# depsight

GitHub-connected security dashboard: CVEs, licenses, and dependency health, self-hosted.

**Live demo:** [depsight.opentriologue.ai](https://depsight.opentriologue.ai/). Sign in with a GitHub account. The password-less Dev Login exists only in a development build (`make dev`, see [Quick start](#quick-start)).

![depsight dashboard: a repository CVE summary with risk score, severity breakdown, and an advisory list of CVE IDs, affected ranges, and fix versions](docs/img/dashboard.png)

## Overview

Dependency trees rot quietly: a CVE disclosed against a dependency installed six months ago will not surface until something fails, or until a customer asks. depsight is a self-hosted dashboard that keeps scanning every repository a team owns for known CVEs, licenses and stale dependencies, so "are we shipping known-vulnerable code right now?" is a dashboard view rather than an afternoon of manual audits. It covers npm, Python, Go, Java, Rust and PHP, and combines the Dependabot alerts GitHub has raised with its own OSV lookup over the dependencies declared in each repository's manifests.

For the broader operational picture beyond security, see [agent-ops-dashboard](https://github.com/LanNguyenSi/agent-ops-dashboard), which complements depsight with a fleet-wide repo-health view.

## Key features

- Per-repo CVE scanning: severity breakdown, risk scores, vulnerability timeline.
- License detection and copyleft/policy-driven compliance checking.
- Dependency age tracking, outdated alerts, and Dependabot status, with bulk-enable across repos.
- PR comments listing the open Dependabot alerts that were not in the repository's latest completed CVE scan (see [docs/configuration.md](docs/configuration.md#pr-scan-webhook-optional)).
- Slack and webhook alerts.
- SBOM export (CycloneDX 1.4).
- A policy engine for custom CVE, license and dependency rules.
- An MCP server for agent access (Claude and other MCP-capable clients).

Full feature list, including known limitations, in [docs/features.md](docs/features.md).

## Quick start

Prerequisites: Docker Engine 25 or later with the buildx plugin to run one of the production stacks ([Self-hosting](docs/configuration.md#self-hosting): their healthcheck uses `start_interval`, which needs Engine 25); the quick start below needs Compose 2.24 or later and no more. The reasons for these minimums are in [docs/configuration.md](docs/configuration.md#docker-version-minimums).

```bash
git clone https://github.com/LanNguyenSi/depsight.git
cd depsight
make dev          # docker compose up: app + Postgres, pushes the DB schema, starts dev server
```

Open http://localhost:3000 and click **Dev Login**. No GitHub OAuth credentials needed for a first look. Add `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET` to `.env` to connect real repos. See [docs/configuration.md](docs/configuration.md) for env vars and Make targets, and [Self-hosting](docs/configuration.md#self-hosting) for a production deployment (`docker-compose.yml`; `docker-compose.traefik.yml` is the hosted instance's file, see [Which compose file](docs/configuration.md#which-compose-file)).

## Usage

Trigger a CVE scan for a tracked repository over the REST API:

```bash
curl -X POST http://localhost:3000/api/scan \
  -H "Authorization: Bearer <token>" \
  -H "Content-Type: application/json" \
  -d '{"repoId": "<repo-id>"}'
```

Create an API token on the Settings page (or via `POST /api/tokens` from a signed-in session); triggering scans needs the WRITE scope (the Settings form preselects READ; `POST /api/tokens` without a scope creates a WRITE token). The dashboard UI covers the same actions without a token. Endpoint reference in [docs/api.md](docs/api.md).

## Known limitations

- A scan with 0 advisories does not rule out a vulnerable package that is only installed transitively: it shows up only once GitHub has raised a Dependabot alert for it (not so for PHP with a `composer.lock`, whose locked release versions are asked about too).
- License detection does not cover Go (modules are listed as `UNKNOWN`).

The full list is in [docs/features.md](docs/features.md#known-limitations).

## Documentation

| Doc | Description |
|---|---|
| [docs/configuration.md](docs/configuration.md) | Env vars, Make targets, GitHub OAuth, self-hosting, database backup and restore, how CI Health syncs GitHub Actions data |
| [docs/rollback.md](docs/rollback.md) | What a relay rollback does not undo (the database schema), safe schema changes, recovery runbook |
| [docs/api.md](docs/api.md) | REST API reference |
| [docs/architecture.md](docs/architecture.md) | Architecture: Next.js App Router, Prisma, project layout |
| [docs/features.md](docs/features.md) | Full feature list and known limitations |
| [docs/roadmap.md](docs/roadmap.md) | Planned work |
| [docs/ways-of-working.md](docs/ways-of-working.md) | Git workflow, deployment, code review checklist |
| [mcp/README.md](mcp/README.md) | MCP server for agent access |
| [CHANGELOG.md](CHANGELOG.md) | Release notes |

## Development

```bash
npm install
npx prisma generate   # required before build on a fresh clone
npm run build
npm test              # vitest
npm run lint          # eslint
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for the full PR workflow, the checks CI runs, and the Docker Compose dev setup.

## License

MIT.

---

Generated with [ScaffoldKit](https://github.com/LanNguyenSi/scaffoldkit).
