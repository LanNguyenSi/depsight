---
type: overview
title: MCP server versus the web API - a thin proxy, narrower than the dashboard
description: every MCP tool calls the same authenticated REST API the dashboard uses, through one HTTP client with no direct database access; only one tool (depsight_rescan) writes, and the MCP surface has no equivalent for policy CRUD, finding triage (acknowledge, ignore, reopen), tokens, webhooks, Slack config, the Dependabot status check and Dependabot enable, repo sync, PR-triggered scans, CI sync, export, or direct license scans (depsight_rescan's target option refreshes CVE data, the dependency-age data through POST /api/deps, or both).
tags: [mcp, api, surface]
timestamp: 2026-12-22T17:36:42Z
sources:
  - mcp/src/server.ts
  - mcp/src/client.ts
  - mcp/src/tools/ci.ts
  - mcp/src/tools/cves.ts
  - mcp/src/tools/deps.ts
  - mcp/src/tools/history.ts
  - mcp/src/tools/license.ts
  - mcp/src/tools/policy.ts
  - mcp/src/tools/repos.ts
  - mcp/src/tools/rescan.ts
  - mcp/src/tools/sbom.ts
  - app/api/policies/route.ts
  - app/api/policies/[id]/route.ts
  - app/api/policies/evaluate/route.ts
  - app/api/license/route.ts
  - app/api/deps/route.ts
  - app/api/scan/route.ts
  - app/api/sbom/route.ts
  - lib/auth-api.ts
  - app/api/repos/route.ts
  - app/api/repos/tracked-ids/route.ts
  - app/api/overview/route.ts
  - app/api/history/route.ts
  - app/api/ci/analytics/[repoId]/route.ts
  - app/api/ci/analytics/cross-repo/route.ts
  - app/api/advisory-state/route.ts
  - app/api/dependabot/check/route.ts
  - docs/api.md
  - docs/features.md
---

## The MCP server has no database access of its own

`createServer` (`mcp/src/server.ts:31-43#"return server;"`) iterates the exported `TOOL_REGISTRARS` list (`mcp/src/server.ts:19-20#"export const TOOL_REGISTRARS = ["`) and registers 11 tools, one call each to `registerRepoTools`/`registerCveTools`/`registerDepsTools`/`registerLicenseTools`/`registerHistoryTools`/`registerPolicyTools`/`registerCiTools`/`registerSbomTools`/`registerRescanTools`. Every one of them calls a method on `DepsightClient` (`mcp/src/client.ts:18-19#"constructor(private readonly config: Config) {}"`), whose only I/O is `fetch()` against `config.gatewayUrl` with an `Authorization: Bearer <dsat_...>` header (`mcp/src/client.ts:38-47#"signal: init?.signal,"`). No `prisma`/`@prisma` import exists anywhere under `mcp/src` (verified by grep, zero matches outside the tool descriptions' own text). The MCP server cannot diverge from the web API's authorization or business logic; it can only be a narrower client of it, using the same `dsat_` token scoping (`READ`/`WRITE`) the dashboard's own token management already documents. It does change strings on the way out: every tool result passes one builder in `mcp/src/tools/shared.ts`, which removes control and format characters from every string, cuts a string at 4096 characters, and adds a second content block naming the fields of that tool that hold text from third parties, so a field's text is not always byte-identical to the web API's (`mcp/README.md`, section "Text from third parties").

## Tool-to-endpoint map

| MCP tool | Backing endpoint |
|---|---|
| `depsight_list_repos` | `GET /api/repos` (`mcp/src/client.ts:74#"/api/repos"`), merged with `GET /api/repos/tracked-ids` (`mcp/src/client.ts:88#"/api/repos/tracked-ids"`) |
| `depsight_get_overview` | `GET /api/overview` (`mcp/src/client.ts:78#"/api/overview"`) |
| `depsight_get_cves` | `GET /api/scan` (`getScan`, `mcp/src/client.ts:91-93#"/api/scan"`) |
| `depsight_get_deps` | `GET /api/deps` (`mcp/src/client.ts:95-97#"/api/deps"`) |
| `depsight_get_license_report` | `GET /api/license` (`mcp/src/client.ts:99-101#"/api/license"`) |
| `depsight_get_history` | `GET /api/history` (`mcp/src/client.ts:103-105#"/api/history"`) |
| `depsight_list_policies` | `GET /api/policies` (`mcp/src/client.ts:107-109#"/api/policies"`) |
| `depsight_evaluate_policy` | `POST /api/policies/evaluate` (`mcp/src/client.ts:111-113#"/api/policies/evaluate"`) |
| `depsight_ci_analytics` | `GET /api/ci/analytics/[repoId]` or `.../cross-repo` (`mcp/src/client.ts:119-133#"query: { period },"`) |
| `depsight_get_sbom` | `GET /api/sbom` (`mcp/src/client.ts:115-117#"/api/sbom"`) |
| `depsight_rescan` | `POST /api/scan` (`mcp/src/client.ts:142-144#"/api/scan"`) and, for its `deps`/`all` targets, `POST /api/deps` (`rescanDeps`, `mcp/src/client.ts:154-163#"/api/deps"`) |

Every route in this table resolves its caller with `resolveRequestUser` (`lib/auth-api.ts`), which accepts a browser session or a `dsat_` Bearer token; a route that called the session-only `auth()` would answer an MCP call with a 401 even for a valid token, which is why `GET /api/sbom` was moved onto `resolveRequestUser`. The token's scope is enforced only where a route persists data (`POST /api/scan` and `POST /api/deps`, 403 for a `READ` token), so every other tool works with either scope.

## Exactly one tool writes; the other POST does not

`depsight_rescan` is the only tool that mutates state. With `target: "cves"` (the default when `target` is omitted) or `"all"`, its `POST /api/scan` triggers `scanRepository()`, the CVE scan pipeline (`app/api/scan/route.ts:42#"const result = await scanRepository(user.id, repoId,"`), the same one the dashboard's own rescan action uses; with `target: "deps"` or `"all"`, its `POST /api/deps` (client method `rescanDeps`) triggers `scanDependencies()` (`app/api/deps/route.ts:60#"const result = await scanDependencies(user.id, repoId, user.githubToken);"`), the same dependency-age pipeline the dashboard uses, and `depsight_get_deps` then reads back that fresh scan. What it never refreshes is the license scan (`scanLicenses`), so a call to `depsight_get_license_report` right after `depsight_rescan` can still return data from before that call, unchanged. `depsight_evaluate_policy` is also a `POST`, but its own description says "Read-only, does not mutate state" (`mcp/src/tools/policy.ts:39#"Evaluate the user's enabled policies (LICENSE_DENY,"`), and the route it calls, `app/api/policies/evaluate/route.ts`, only calls `evaluatePolicies()` and returns the resulting JSON; no Prisma write call appears anywhere in that route. This confirms the "read-only apart from the scan trigger" framing in the MCP server sections of `docs/features.md` and `docs/api.md` precisely: it means read-only apart from the one tool that scans, not "every POST is a write."

## What the web API can do that MCP cannot

The MCP surface has no tool for: creating, updating, or deleting a policy (`POST`/`PUT`/`DELETE` on `/api/policies` and `/api/policies/[id]`, MCP only lists and evaluates); acknowledging, ignoring or reopening a finding (`PUT`/`DELETE /api/advisory-state`, `app/api/advisory-state/route.ts:58#"export async function PUT(req: NextRequest) {"` and `app/api/advisory-state/route.ts:150#"export async function DELETE(req: NextRequest) {"`; `depsight_get_cves` only reads each advisory's `state`, which `GET /api/scan` attaches at `app/api/scan/route.ts:142#"state: stateByKey.get("`); API token management (`/api/tokens`); webhook configuration (`/api/webhooks`, `/api/webhook-secrets`); Slack configuration (`/api/slack`); the Dependabot status check (`GET /api/dependabot/check`, `app/api/dependabot/check/route.ts:15#"export async function GET() {"`) and enabling Dependabot, singly or in bulk (`/api/dependabot`, `/api/dependabot/enable-all`); manually triggering a repo sync (`/api/repos/sync`) or CI sync (`/api/ci/sync`); a PR-triggered scan (`/api/pr-scan`); triggering a license scan directly (`POST /api/license`, `app/api/license/route.ts:17#"export async function POST(req: NextRequest) {"`; no `depsight_rescan` target covers it); or a repository export bundle (`/api/export`). An agent restricted to the MCP tools can read an existing policy and evaluate it against a scan, but cannot author or change one, and it can read a finding's triage state but not set or clear it; the same gap still applies to license data, where `depsight_rescan`'s `cves`/`deps`/`all` target set leaves no way to force a license report fresh. Dependency data left this gap when `depsight_rescan` gained the `deps` target; it is reachable only through that tool and only with a WRITE-scoped token (`POST /api/deps` answers 403 for a `READ` token).
