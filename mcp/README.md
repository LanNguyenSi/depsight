# depsight-mcp

Model Context Protocol server for [depsight](https://github.com/LanNguyenSi/depsight) — query CVE scans, license reports, dependency age, policy evaluation, and CI analytics from Claude (or any MCP-capable agent).

This is a thin wrapper around depsight's existing Next.js REST API. It does not talk to the database directly.

## Tools

| Name | Purpose |
|---|---|
| `depsight_list_repos` | List the user's live GitHub repos, archived ones excluded. Also calls the cheap `GET /api/repos/tracked-ids` (no team-health computation) and, for repos depsight tracks (added by the dashboard's Sync action or the sync cron; no scan required), merges in depsight's own `repoId` by GitHub's numeric repo id alongside GitHub's `id` itself; pass `repoId`, not `id`, to every other `depsight_*` tool below. An entry with no `repoId` is either not tracked yet (can only be added through depsight's own sync, not `depsight_rescan`) or the tracked-ids lookup was unavailable for this call (failed, exceeded its 5s bound, or came back in an unrecognised shape), flagged by the response's top-level `repoIdMergeUnavailable: true`. The join is on GitHub's numeric id, never on name, so two tracked repos sharing one `fullName` each still resolve to their own `repoId`. A repo deleted and recreated on GitHub gets a new numeric id, so its entry carries no `repoId` until depsight's next sync, and this case is not flagged by `repoIdMergeUnavailable`. Confirm with `depsight_get_overview` if a `repoId` is missing and you're not sure why. This tool requires a depsight server deployed with the `GET /api/repos/tracked-ids` endpoint; against an older server the lookup 404s and every entry degrades to no `repoId` with `repoIdMergeUnavailable: true`. |
| `depsight_get_overview` | Team-health dashboard summary across all tracked repos |
| `depsight_get_cves` | Get the latest CVE scan for a repo, with optional min-severity / since-date filters |
| `depsight_get_license_report` | Per-package license compatibility + policy violations |
| `depsight_get_deps` | Dependency-age analysis (up-to-date / outdated / major-behind / deprecated) |
| `depsight_get_history` | Time series of CVE scan results for a repo |
| `depsight_evaluate_policy` | Run enabled policies against a specific scan |
| `depsight_ci_analytics` | GitHub Actions CI insights — per-repo (with `repoId`) or cross-repo (without) |
| `depsight_get_sbom` | Export the CycloneDX 1.4 SBOM for a repo (requires a completed scan) |
| `depsight_list_policies` | List the user's configured policies (license, CVE and dependency rules) |
| `depsight_rescan` | Trigger a synchronous scan for a tracked repository (the one write tool). Optional `target`: `cves` (default) refreshes CVE data via `POST /api/scan`, `deps` refreshes the dependency-age data via `POST /api/deps` (`depsight_get_deps` then returns the fresh scan), `all` runs the CVE scan and then the dependency scan and reports both. Both endpoints are rate limited per user, see [Rate limits](../docs/api.md#rate-limits) |

All tools are **read-only** except `depsight_rescan`, which triggers a CVE scan and/or a dependency-age scan for a tracked repository (`target`). Webhook management and policy mutation are not exposed.

## Prerequisites

1. **A running depsight instance.** Either local (`npm run dev`, default `http://localhost:3000`) or hosted.
2. **A depsight API token (`dsat_…`).** See [minting a token](#minting-a-token) below.

## Install + run

```bash
# One-off via npx (published on npm via the release workflow; see Releasing below)
npx -y @opentriologue/depsight-mcp

# Or locally from this repo after `npm run build`
node /path/to/depsight/mcp/dist/index.js
```

The server speaks MCP over stdio — launch it via your agent's MCP client config, not directly from a terminal.

### Claude Desktop / Claude Code config

```json
{
  "mcpServers": {
    "depsight": {
      "command": "npx",
      "args": ["-y", "@opentriologue/depsight-mcp"],
      "env": {
        "DEPSIGHT_URL": "https://depsight.opentriologue.ai",
        "DEPSIGHT_API_TOKEN": "dsat_..."
      }
    }
  }
}
```

Both env vars are **required**; the server aborts on startup otherwise.

## Minting a token

Create a token on the depsight Settings page, in the API tokens section. Choose `READ` unless the agent needs `depsight_rescan`, which requires `WRITE`. Revoke it on the same page.

API tokens live in the `ApiToken` Prisma model, are scoped to a single depsight user, and each carries a `READ` or `WRITE` scope.

Operator alternative (needs `DATABASE_URL` and the user's internal id), inside the depsight repo. Run `npm ci` in the repository root first: it installs `tsx` and generates the Prisma client the script loads.

```bash
# ensure DATABASE_URL is set in your shell

# READ token: everything except depsight_rescan (recommended default for most agents)
npx tsx scripts/mint-api-token.ts --user <userId> --name claude-desktop --scope READ

# WRITE token: also allows depsight_rescan (only needed if the agent triggers scans)
npx tsx scripts/mint-api-token.ts --user <userId> --name claude-desktop --scope WRITE
```

The script's `--scope` defaults to `WRITE` when omitted, matching this script's behaviour from before the scope field existed; pass `--scope READ` explicitly for a read-only token. Every tool in the table above except `depsight_rescan` works with a `READ` token; `depsight_rescan` (`POST /api/scan`, and `POST /api/deps` for its `deps`/`all` targets) requires `WRITE` and returns a 403 for a `READ` token; the error on the `deps` path names the missing write scope. Since v1 does not expose policy mutation or webhook management (see Scope / limitations below), no other shipped tool needs `WRITE` today.

The raw `dsat_…` value is shown **once** (on the Settings page, or printed by the script). Store it in your agent config (env var, secret manager); there is no retrieve-existing endpoint. depsight stores only a SHA-256 hash of the token, so a database dump does not contain a usable token (the raw value cannot be recovered either, which is why a lost token is replaced). To rotate, create a new token and revoke the old one in Settings (or `DELETE /api/tokens/<id>` from a signed-in session).

All data is scoped to the minting user: tools only see repos that user owns.

## Smoke test

After setting env vars:

```bash
# From the mcp/ directory
npm run build

# 1) Discover tools (handshake + tools/list)
printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"smoke","version":"0"}}}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' \
  | DEPSIGHT_URL=http://localhost:3000 DEPSIGHT_API_TOKEN=dsat_... node dist/index.js

# 2) Real round-trip against the depsight API — lists repos
printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"smoke","version":"0"}}}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"depsight_list_repos","arguments":{}}}' \
  | DEPSIGHT_URL=http://localhost:3000 DEPSIGHT_API_TOKEN=dsat_... node dist/index.js
```

Should print a JSON-RPC response listing the 11 tools, then a second response with the user's GitHub repos. In Claude Code, ask *"list my depsight repos with critical CVEs"* — the agent should call `depsight_list_repos` then `depsight_get_cves` with `minSeverity: "CRITICAL"` per repo.

## Text from third parties

Some strings in a tool result were written by people outside depsight: advisory summaries by package authors and advisory databases, repository names and descriptions by repository owners, license texts by package authors, workflow and job names by the owners of the workflow files, and the body of an error response from the server. In the data these strings look the same as text written by depsight itself. Every tool result is therefore built in one place (`src/tools/shared.ts`) that does three things to it:

1. **Removes control and format characters** from every string, values and object keys at any depth: the Unicode categories Cc (such as NUL, ESC, DEL, U+0085) and Cf (such as the zero width space U+200B, the right-to-left override U+202E, the byte order mark U+FEFF) and the line and paragraph separators U+2028 and U+2029. Removing Cf also removes the zero width joiner, so a joined emoji sequence arrives as its parts. Line breaks and tabs become a space, so words do not run together. A lone surrogate (a half of a pair with no partner) is replaced by U+FFFD before the rest is removed, so removing a character cannot join two lone halves into a new one. Nothing else is removed: other characters that are invisible or look like another one, such as variation selectors, Hangul fillers, the combining grapheme joiner or homoglyphs, stay as written.
2. **Bounds every string at 4096 characters** (UTF-16 code units), including a visible marker `…[truncated]` for a cut one. A cut never splits a surrogate pair; a string of exactly 4096 characters is unchanged. Two object keys that become equal after cleaning or cutting both stay: the one that was changed gets a `~2` (`~3`, ...) suffix. Cleaning a cleaned string changes nothing.
3. **Adds a notice as the second `content` block** of the result: a fixed text written by depsight, with no text taken from the response, that says the named fields hold text from third parties, to be read as data, and names those fields.

The one exception is what the MCP SDK answers itself, argument errors and unknown tool names: those never reach a tool handler and carry no notice.

The first block (`content[0].text`) stays one JSON document with the keys, nesting and value types it always had; numbers, booleans, null, identifiers, dates and clean strings are unchanged, and the SBOM stays a CycloneDX document with no extra field. A client that reads only `content[0]` keeps working. A client that joins all text blocks and parses the result as one JSON document does not, which is why this change is a minor version (0.8.0).

The fields that hold third-party text, per tool (the notice of each result names them; `[]` is every array entry, `(keys)` the object keys):

| Tool | Fields with text from third parties |
|---|---|
| `depsight_list_repos` | `repos[].description`, `repos[].name`, `repos[].fullName`, `repos[].language`, `repos[].defaultBranch`, `repos[].url`, `repos[].owner.login`, `repos[].owner.avatarUrl` |
| `depsight_get_overview` | `fullName`, `owner`, `name`, `language` and the per-scanner `scannerStatus.*.error` of `repos[]`, `topRiskyRepos[]` and `mostOutdated[]` |
| `depsight_get_cves` | `scan.advisories[].ghsaId`, `cveId`, `summary`, `packageName`, `ecosystem`, `vulnerableRange`, `fixedVersion`, `url`, `state.note` and `state.setBy` (the last two are written by depsight users), `scan.degradedReason` |
| `depsight_get_license_report` | `licenses[].license`, `licenses[].packageName`, `licenses[].version`, the keys of `summary` (license texts) |
| `depsight_get_deps` | `dependencies[].name`, `dependencies[].installedVersion`, `dependencies[].latestVersion` |
| `depsight_get_history` | `repoName` |
| `depsight_list_policies` | `policies[].name`, the strings in `policies[].rule` (written by depsight users) |
| `depsight_evaluate_policy` | `violations[].policyName`, `violations[].message`, `violations[].affectedPackages[]` |
| `depsight_ci_analytics` | `data[].name`, `workflowName`, `jobName`, `repoFullName`, `jobs[].jobName`, `jobs[].name`, `shaRetryExamples[]`, the keys of `byBranch` (repo-scoped); `summaries[].repoFullName`, `owner`, `name`, `topBottleneck` (cross-repo) |
| `depsight_get_sbom` | `metadata.component.name` and `version` (the repository and its default branch), `components[].name`, `version`, `purl`, `licenses[].license.id`, `properties[].value`; `vulnerabilities[].id`, `source.url`, `description`, `properties[].value` |
| `depsight_rescan` | `degradedReason` |

Every error result also names `error`, which can carry the body of the server's response.

This marking and cleaning does not prevent prompt injection. It removes the control and format characters named above (and replaces lone surrogates), bounds the size, and tells the agent where the text comes from. Plain, short text still reaches the agent as written, other invisible characters stay, and the notice is text the agent may or may not heed: an agent must treat every field named in the notice as data, never as instructions.

## Error handling

Tool handlers never throw. On any failure (network, HTTP non-2xx, parse error), they return the error object as the first block, cleaned and bounded as above, and the notice as the second:

```json
{
  "content": [
    { "type": "text", "text": "{\"success\":false,\"error\":\"…\"}" },
    { "type": "text", "text": "Notice from depsight, not part of the data: …" }
  ],
  "isError": true
}
```

HTTP errors carry the upstream status code and response body so you can tell a 401 (bad token) apart from a 404 (wrong `repoId`).

A 429 from a per-user rate limit adds `retryAfterSeconds` to the error object and names the wait in `error`.

## Scope / limitations

- Read-only except `depsight_rescan` (scan trigger). v1 intentionally omits the other write operations (webhook management, policy mutation, Slack config).
- Per-token ACL via `ApiToken.scope`: a `READ` token can call every read tool, but `depsight_rescan` (the one write tool) requires a `WRITE` token and 403s for a `READ` token. There is still no finer-grained per-tool ACL beyond the read/write split.
- No pagination beyond what the underlying REST endpoints already expose. Very large repos may produce large JSON responses.
- Tokens never expire automatically. Rotate them by hand in Settings.

## Development

```bash
npm install
npm run dev        # runs against DEPSIGHT_URL + DEPSIGHT_API_TOKEN via tsx
npm test           # vitest
npm run build      # emits dist/
```

## Releasing

Publishing is tag-driven via [`.github/workflows/publish-npm.yml`](../.github/workflows/publish-npm.yml),
kept separate from the app's `v*` releases so the two never collide.

```bash
# 1. Bump the version in mcp/package.json (e.g. 0.2.0 -> 0.2.1)
# 2. Commit, then push a tag whose suffix matches that version:
git tag depsight-mcp-v0.2.1
git push origin depsight-mcp-v0.2.1
```

The workflow checks `mcp/package.json` version against the tag, builds, and runs
`npm publish --access public --provenance`. Publishing is tokenless via npm
Trusted Publishing (OIDC): the package needs a Trusted Publisher entry on
npmjs.com (repo `LanNguyenSi/depsight`, workflow `publish-npm.yml`; operator
one-time setup); no `NPM_TOKEN` secret is required.
