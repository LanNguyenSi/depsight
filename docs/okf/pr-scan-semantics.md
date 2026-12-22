---
type: module
title: PR scan semantics - open Dependabot alerts against the newest completed CVE scan, not the pull request diff
description: POST /api/pr-scan and the GitHub pull_request webhook both run scanPRAndComment, which lists the repository's open Dependabot alerts whose GHSA id is not among the Advisory rows of the caller's newest COMPLETED CVE Scan row (rows without a cvePayload, which the license and dependency scanners write, are skipped); it never reads the pull request's changes, never queries OSV, stores nothing, reports a Dependabot-only total and risk score over the raw alert list, and keeps one German comment per pull request by updating the comment that carries its marker.
tags: [pr-scan, webhook, cve, dependabot]
timestamp: 2026-12-22T17:36:42Z
sources:
  - lib/pr/pr-scanner.ts
  - lib/pr/comment-formatter.ts
  - lib/cve/github-advisories.ts
  - app/api/pr-scan/route.ts
  - app/api/webhooks/github/route.ts
  - app/api/scan/route.ts
  - lib/cve/scanner.ts
  - lib/license/scanner.ts
  - lib/deps/scanner.ts
  - lib/cron/auto-scan.ts
---

`docs/configuration.md` ("What the PR scan compares") and `docs/api.md` describe the PR scan for users. This doc traces the mechanism across the files that produce it, and the cases where it has no baseline at all.

## Two entry points, one function

Both entry points call `scanPRAndComment(accessToken, owner, repo, prNumber, userId)` in `lib/pr/pr-scanner.ts`.

- `POST /api/pr-scan` is session-only (`app/api/pr-scan/route.ts:19-23#"return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });"`). It is limited to 120 calls per user and hour and answers `429` over that (`app/api/pr-scan/route.ts:26-29#"return rateLimitedResponse(limit);"`). It passes the signed-in user's stored GitHub token, read from the `User` row because the session does not carry it, and the user id (`app/api/pr-scan/route.ts:53-59#"session.user.id,"`), waits for the result and answers `500` with the fixed message `PR scan failed` when the scan throws; the thrown message goes to the server log with the `pr-scan` tag and never into the body (`app/api/pr-scan/route.ts:66#"return serverError('pr-scan', 'PR scan failed', error);"`, `lib/http/server-error.ts:20-22#"return NextResponse.json({ error: fallback }, { status: 500 });"`).
- `POST /api/webhooks/github` acts for the oldest tracking row whose secret verifies the delivery (`app/api/webhooks/github/route.ts:348-356#"orderBy: { createdAt: 'asc' },"`, `app/api/webhooks/github/route.ts:383-384#"if (!tracked) return invalidSignature();"`), only for the `opened` and `synchronize` actions (`app/api/webhooks/github/route.ts:37#"const SCAN_ACTIONS = new Set(['opened', 'synchronize']);"`). After the fork rule, the replay guard and the rate limits it starts the scan with that row owner's GitHub token without awaiting it and answers `202` (`app/api/webhooks/github/route.ts:444-458#"return NextResponse.json({ ok: true, accepted: true }, { status: 202 });"`). A failed scan is only logged, and its replay keys are released so GitHub can redeliver (`app/api/webhooks/github/route.ts:450-453#"prWebhookDeliveries.forget(bodyKey);"`).

The flowchart below shows what one PR scan reads and writes.

```mermaid
flowchart TD
  A["POST /api/pr-scan<br/>(session user's token)"] --> S["scanPRAndComment<br/>lib/pr/pr-scanner.ts"]
  B["POST /api/webhooks/github<br/>(verified row owner's token)"] --> S
  S -->|"caller's tracked row"| P[("Scan<br/>newest COMPLETED row with a cvePayload")]
  S -->|"owner, repo"| D["fetchRepoAdvisories<br/>open Dependabot alerts"]
  D --> N{"ghsaId among the<br/>baseline's Advisory rows?"}
  P -->|"Advisory ghsaIds"| N
  N -->|"yes"| X["not listed<br/>(still counted in total and risk score)"]
  N -->|"no: new"| F["formatCVEComment<br/>lib/pr/comment-formatter.ts"]
  D -->|"total, risk score<br/>(all open alerts)"| F
  F --> G["GitHub issue comment<br/>update by marker, else create"]
```

## What is compared

The current side is the repository's open Dependabot alerts, read through `fetchRepoAdvisories` (`lib/pr/pr-scanner.ts:24#"const scanResult = await fetchRepoAdvisories(accessToken, owner, repo);"`), which pages through `listAlertsForRepo` with `state: 'open'` (`lib/cve/github-advisories.ts:93-97#"state: 'open',"`). The module imports no OSV code (`lib/pr/pr-scanner.ts:1-5#"import { formatCVEComment } from './comment-formatter';"`), so the OSV channel of the CVE scan (and the Packagist lookup that follows it) takes no part. The function calls no pull request endpoint either: the pull request number only selects where the comment goes, so neither the diff nor the head commit is read.

The baseline is the caller's tracked row of the repository (`lib/pr/pr-scanner.ts:19-20#"where: { owner, name: repo, userId, tracked: true },"`) and its newest `Scan` row with status `COMPLETED` and a `cvePayload` (the same filter `GET /api/scan` and `GET /api/history` use), ordered by `scannedAt` (`lib/pr/pr-scanner.ts:32-42#"include: { advisories: { select: { ghsaId: true } } },"`). An alert counts as new when its `ghsaId` is not among that row's Advisory rows (`lib/pr/pr-scanner.ts:50-51#"(a) => !previousGhsaIds.has(a.ghsaId),"`). The match is on the GHSA id alone, not on the package.

Consequences that follow from the code:

- **Only a CVE scan is a baseline.** The query carries `cvePayload: { not: Prisma.DbNull }`, as `GET /api/scan` does when it picks the latest CVE scan (`app/api/scan/route.ts:73-81#"orderBy: { scannedAt: 'desc' },"`). The license and dependency scanners write `Scan` rows too (`lib/license/scanner.ts:18-20#"data: { repoId, status: 'RUNNING' },"`, `lib/deps/scanner.ts:26-37#"data: { repoId, status: 'RUNNING' },"`) and attach no Advisory rows to them, so a newer completed license or dependency scan no longer hides the last CVE scan's advisories. The cron starts all three scanners together for each due repository (`lib/cron/auto-scan.ts:134-137#"scanDependencies(user.id, repo.id, user.githubToken),"`), and the dependency scan's row normally carries the latest `scannedAt` after a cycle, which is why the filter matters.
- **No tracked row or no CVE scan, no baseline.** When the caller tracks no row for the repository, or no completed CVE scan exists, `previousGhsaIds` stays empty and every open alert is new; `hasBaseline` stays `false` too, and the comment then says there is no earlier CVE scan to compare with instead of wording its result against the last one (`lib/pr/pr-scanner.ts:30-44#"hasBaseline = true;"`). `POST /api/pr-scan` does not check tracking before it scans.
- **Nothing is stored.** The PR scan writes no `Scan` or `Advisory` row, so repeated PR scans compare against the same baseline until another scan of the repository completes. An alert that is not in that baseline is listed on every pull request scanned until then.
- **Dependabot off reads as "no new CVEs".** A `404` or a `403` that is not a rate limit returns an empty result flagged `dependabotDisabled` (`lib/cve/github-advisories.ts:129-131#"return { ...buildScanResult([]), dependabotDisabled: true };"`). `scanPRAndComment` ignores the flag, so the comment reports zero CVEs with a risk score of 0 and a total of 0: "no new CVEs" against the last CVE scan when the caller's newest completed CVE scan is the baseline, "no open CVEs found" with the note that no earlier CVE scan exists to compare with when there is no baseline (`lib/pr/comment-formatter.ts:12-13#"Keine offenen CVEs"`). A rate-limited `403` is rethrown (`lib/cve/github-advisories.ts:126-127#"throw error; // transient"`) and fails the PR scan.

## Totals and risk score in the comment

The comment's total and risk score are those of the raw Dependabot alert list (`lib/pr/pr-scanner.ts:86-87#"scanResult.riskScore,"`). The CVE scan stores values computed after merging the OSV and Packagist findings and collapsing repeated Dependabot alerts for one advisory and package, so the two can differ in both directions; see [CVE channel merge and scores](cve-channel-merge-and-scores.md). The listed new alerts are not collapsed either: one advisory raised for the same package in two manifests is listed twice.

## Comment upkeep

The comment body starts with the marker `<!-- depsight-cve-scan -->` (`lib/pr/pr-scanner.ts:7#"const DEPSIGHT_COMMENT_MARKER = '<!-- depsight-cve-scan -->';"`). The scan reads the pull request's first 100 comments, with no further pages (`lib/pr/pr-scanner.ts:57-61#"per_page: 100,"`), and updates the first one that contains the marker; otherwise it creates a new comment (`lib/pr/pr-scanner.ts:93-114#"console.error('Failed to post PR comment:', err);"`). A failure to list comments is ignored, so the scan then creates a new comment (`lib/pr/pr-scanner.ts:55-66#"// Can't read comments, proceed anyway"`). A failure to post is logged and returned as `commented: false` with `commentUrl: null` (`lib/pr/pr-scanner.ts:118-121#"commentUrl,"`).

The comment text is German. It lists at most ten new alerts; the overflow line after them ("... und N weitere CVEs.") carries no link, because the comment code has no instance base URL to link to (`lib/pr/comment-formatter.ts:61-63#"weitere CVEs._"`). With a baseline the comment words its result relative to the last CVE scan; without one it says no earlier CVE scan exists to compare with (`lib/pr/comment-formatter.ts:12-13#"gegenüber dem letzten CVE-Scan"`). It does not attribute alerts to the pull request. The footer date is formatted for the `de-DE` locale (`lib/pr/comment-formatter.ts:66#"toLocaleDateString('de-DE')"`).
