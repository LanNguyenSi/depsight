# Features

A complete list of what depsight does today, beyond the headline value props in the README.

## Core scans

- **CVE scanning** per repository: severity breakdown, risk scores, vulnerability timeline, risk score history. The findings come from GitHub Dependabot alerts, from OSV and, for PHP packages, from the Packagist security advisories.
- **License detection** and copyleft compliance checking for npm, Python, Java, Rust and PHP. Go modules are listed with license `UNKNOWN` and flagged for review (see Known limitations).
- **Per-finding triage.** A finding of the CVE list can be acknowledged or ignored for its repository, with the user and time that set it and an optional note (`AdvisoryState`, `PUT`/`DELETE /api/advisory-state`). The state is keyed by advisory id plus package, so it survives the next scan, and clearing it ("Reopen") makes the finding open again. It is informational: the CVE counts, the risk score, policies, notifications and the MCP `depsight_get_cves` counts still include ignored findings (the MCP advisory list carries the `state` object, so an agent can filter on it). The CVE list can hide ignored findings. One scan holds a given advisory and package once: repeated Dependabot alerts for it (one per manifest in a monorepo) count once, and so does an advisory that more than one source reports. The key is the advisory id plus the package name, not the ecosystem, so the same advisory id on the same package name in two ecosystems collapses into the first row seen.
- **Dependency age tracking** and outdated alerts. For npm, the version shown for a package is the manifest floor (the lowest declared spec with its range operator stripped), raised to the lowest of the top-level versions the declaring projects' `package-lock.json` files install for their declarations (a project's own, or for an npm workspace member the root's), only where every declaration is in `dependencies` or `devDependencies`, every declaring project's lockfile proves a higher version and no lockfile installs the floor (the CVE scan's proof); its age and status are computed for the shown version. A declaration in `optionalDependencies`, `peerDependencies` or `bundleDependencies`, yarn-only repositories, lockfileVersion 1, workspaces whose root lockfile does not prove the membership and partially locked repositories keep the floor. A copy installed only as a dependency of another package (nested, or hoisted in a project that does not declare it) is not reflected in the row; a copy of the floor anywhere keeps the floor.
- **Multi-ecosystem support:** npm, Python, Go, Java, Rust, PHP. The CVE scan's OSV channel queries every one of these ecosystems that has a manifest anywhere in the repository (a PHP `composer.json` in a subfolder of a Node.js monorepo is queried as Packagist, and its packages are also looked up in Packagist's own advisories, see Known limitations), each under its own OSV ecosystem, and each advisory carries the ecosystem of its package. The repository's primary ecosystem (the ecosystem of the shallowest manifest, then the most frequent, npm first on a tie) is only the label stored on the scan; a source that fails for one ecosystem is reported as a degraded source naming it (unless it is the primary ecosystem, whose labels stay unchanged), and the other ecosystems still count. Each ecosystem's manifest list is capped at 100 files, so a scan reads at most 600 manifests, and each scanner processes at most 5000 dependency entries per ecosystem (see Known limitations). The license and dependency-age scanners still cover the primary ecosystem only (see Known limitations). What each ecosystem reads is listed under Known limitations.
- **Per-scanner failure marker.** The CVE, license and dependency-age scanners each keep their own last-success time and last failure message per repository. The repository overview table and the dashboard header show a warning when a scanner is failing, naming the scanner, its error and its last success, so a scanner that keeps failing is no longer hidden behind a fresh "last scanned" time. A scanner that ran but could not read its data source (a revoked GitHub token, a GitHub, OSV or Packagist outage) is shown with the same marker, and its last-success time does not advance. `lastScannedAt` now means the last time any scanner succeeded (the auto-scan cron no longer sets it after a failed attempt). `GET /api/overview`, and therefore the MCP overview tool, carries an additive `scannerStatus` field per repository.

## Known limitations

- **Go standard-library advisories are not reported.** OSV records advisories for the Go standard library under the `stdlib` package, matched against the Go toolchain version, not against `go.sum` or the `require` lines. The Go path queries the modules of `go.mod` only and does not read its `go` or `toolchain` line, so a repository on a Go release with a known standard-library advisory shows no finding for it. Check the toolchain version against the Go release notes.
- **PHP versions come from `composer.lock` when there is one.** For each `composer.json` the scan reads the `composer.lock` beside it, when the repository's git tree lists one (one request per lock the tree shows, in the raw media type, so a lock over 1 MB is read too, whether GitHub serves it as text or as bytes; when the tree walk was truncated or fell back to a root probe, the lock beside every `composer.json` is requested and a missing one is skipped): a direct dependency is queried at its locked version, and a locked package the `composer.json` does not list (a transitive or dev package, from `packages` and `packages-dev`) is queried too; branch versions (`dev-main`, `1.x-dev`, `dev-release-2`) are skipped. Without a lock, or when the lock is empty or malformed (skipped silently, like a malformed npm lockfile, with no failure marker), the constraint of `require` is queried at one plain version: the first alternative of an `|` or `||` list, its first term, an `@stability` suffix (dropped from every term, `>=1.0@dev <2.0` is `1.0`) and the operator stripped (whitespace after it allowed), a wildcard read as `.0` (`6.4.*` is `6.4.0`, `^5.4|^6.0` is `5.4`, `2.5.0 as 2.0.0` is `2.5.0`); a first term that is an upper bound, an exclusion or a strict greater-than (`<2.0`, `<=2.0`, `!=2.0`, `>1.2`) gives no version to query, since a strict `>` excludes the version it names, and a `-dev` suffix after `^`, `~` or `>=` is dropped (`^1.2-dev` is `1.2`); `*`, `dev-*` and `-dev` branch aliases (`1.0.x-dev`, `1.2-dev`) are not queried. That version can be older than the installed one. A lock that cannot be fetched (not a 404) shows as an unreadable file. A directory with only a `composer.lock` and no `composer.json` is not detected as a PHP project, because the PHP dependency-age and license scanners read `composer.json` and the manifest list decides the primary ecosystem.
- **PHP advisories also come from Packagist.** The CVE scan sends the names of
  the PHP packages it collected for OSV (same versions, same entry limit), in
  lower case and at most 500 per request, to
  `packagist.org/api/security-advisories/`, whatever OSV answered. An advisory
  whose affected range holds an installed version becomes a finding with the
  source Packagist. A record stands for one GHSA id and for its CVE. Where the
  id listed for the GitHub Advisory Database and the one of the package's
  repository differ, the former counts for a record with a CVE and the latter
  for one without; a record that lists one of the two, or only names a GHSA id
  as its own, has that one. One exception: a record without a CVE and without
  an id of the package's repository, whose link is a GitHub advisory page
  (`https://github.com/<owner>/<repo>/security/advisories/<id>` or
  `https://github.com/advisories/<id>`) naming another id than the one listed
  for the GitHub Advisory Database, stands for the id of the link. A record
  whose own id under these rules belongs to another advisory is still not added
  when Dependabot or OSV reports that id. The finding is not added when Dependabot or
  OSV already reports its id or the CVE for the package (Composer names match
  without regard to letter case). Two Packagist records become one only when
  they share the Packagist id or the CVE; records that share the GHSA id alone
  both stay, the more severe one under that id and the other under its
  Packagist id. The finding's id is otherwise the GHSA id when the record has
  one, else the Packagist id.
  It links to the address Packagist gives when that is an `http(s)` URL, else to
  the advisory's Packagist page. When several installed versions of a package
  are affected, the range and fixed version shown are those of the first. The
  range shown is the contiguous part of the affected range that holds the
  version, taken together with the parts that continue it from a release to its
  first patch release (`=2.4.5|>=2.4.5-p1,<2.4.5-p8` shows `>=2.4.5 <2.4.5-p8`,
  fixed in 2.4.5-p8) unless the whole would end inclusively, which changes what
  is shown and not which versions are affected. A
  version the range comparison does not read as a release gets no Packagist
  finding and does not mark the scan; branch versions such as `dev-main` are
  not collected at all. A request that fails, or an answer, record or affected
  range that cannot be read, marks the scan degraded and keeps the rest. The
  lookup of one scan is bounded as a whole: it keeps at most 5000 findings, its
  matching spends the scan's work steps (see below), and all its requests share
  one deadline of 60 seconds, with no further request after a timeout. Past any
  of these the scan keeps what it has and is degraded. The PR scan does not ask
  Packagist.
- **The license and dependency-age scanners cover the primary ecosystem only.** A repository whose primary ecosystem is npm and that also holds a nested Python, Go, Rust, Java or PHP project gets licenses and dependency ages for the npm part only. The CVE scan does not have this limit (see Multi-ecosystem support).
- **A scan processes at most 5000 dependency entries per ecosystem.** The manifest cap bounds the files read, not what they hold, so each of the three scanners also keeps at most 5000 entries per ecosystem (the CVE scan per queried ecosystem, the license and dependency-age scanners for the primary one): registry lookups, OSV queries and stored rows follow that list, not the manifests. An entry is a dependency name for the license and dependency-age scanners and a (name, version) pair for the CVE scan, so a lockfile that records many versions of one package, the transitive packages of a `composer.lock` and the versions the npm narrow override adds count too. The cut is by position on the finished list, in the order the scan already builds it, so two scans of the same repository state keep the same entries. For the dependency-age and license scanners and the non-npm lists that is the manifest order (the root manifest first, then deeper ones); the npm CVE list is the unioned declarations, then the lockfile copies and range floors added per declaration, then the narrow override's additions, then the floors of ranges a budget left unchecked, so when nested manifests fill the limit a root entry in that tail can fall out. It comes after every lookup the full list is needed for (the npm narrow override, repository-local npm and Go names, Java managed versions, the Rust workspace and lock), so no kept entry changes its version because of it. A scan above the limit stores what it kept but counts as degraded: no success time, and a reason such as `npm dependency entries capped: kept 5000 of 5120` that names the ecosystem and the two counts, never a package name (a scan keeps at most five reasons, so with many ecosystems or sources over the line a further one appears only in the `+N more` count). One npm scan also has two work budgets, far above what ordinary repositories need: 3,000,000 comparators (`^1.2.3` has two) tested when declared ranges and `overrides` are checked against lockfile content, and 300,000 characters of distinct dependency specs parsed (a text counts once per mode, strict and loose). Past the first an unchecked range counts as not satisfied and its floor is queried behind every other entry; past the second a spec is not read: the versions the lockfiles record for its name are queried as for a spec without a range, the version the lockfile of its own project installs for it is queried whatever the range says (so a package declared only in `optionalDependencies` or `peerDependencies` is still covered), and nothing the narrow override would drop is dropped. npm text has length limits as well: a package name over 214 characters or a version over 256 is skipped, a spec over 16,000 characters is not read (with the consequences of the character budget), a `package.json` or `package-lock.json` with an object key over 4,096 characters is not read at all, and neither is a `package-lock.json` that holds any string over 16,000 characters; such a file counts as unreadable. A value of another shape is never turned into text: a spec that is an array or object and a dependency field that is neither an object nor null are left out, and a lockfile name or version that is an array or object is skipped. The scan is then degraded, unless what was left out declares nothing the scan reads. They cover npm only. Past a budget or a length limit the result can be incomplete: what was skipped or not read is missing from it, and the scan is degraded, with a reason that names the limit (`npm package names: over 214 characters, skipped`) and never repository text. Exactly 5000 entries are not degraded. The entries past the limit are not scanned, so their advisories, licenses and ages are missing from the result until the repository holds fewer.
- **A scan reads a bounded amount of manifest text and does a bounded amount of work on it.** The entry limit above counts entries at the end; these limits bound the reading and the resolution before it. They are counted, never timed, so the same repository gets the same result on every run. *Bytes.* A manifest or lockfile over 1 MiB (1,048,576 bytes) is not parsed, a `composer.lock` over 8 MiB is not parsed, and one scanner run takes in at most 16 MiB of manifest and lockfile content over all ecosystems. Files are admitted in a fixed order, the manifests of an ecosystem before its lockfiles and each in path order, whichever request answers first; the first file that would take the run past 16 MiB, and every file after it, is not read: a run whose content budget turned one file away asks for no further manifest file, and neither does one that has used its 16 MiB up (the other files of the batch that holds the turned-away one have already arrived, and they are refused one after the other, so a run that stopped short of the 16 MiB takes nothing more in). GitHub serves no content for a file over 1 MB through its default contents type: such a file counts as a file over the limit (before, it read as an empty file and nothing said so). Python files no parser reads (`setup.py`, `Pipfile`, and a `requirements.txt` beside a `pyproject.toml` that declares dependencies) are not requested and take nothing from the 16 MiB. A lockfile shared by several manifests is read and counted once. *Declarations.* A parser reads the first 20,000 declarations of a file (dependencies, locked packages, dependency blocks, requires, `[[package]]` blocks, each descriptor of a `yarn.lock` block header, and each name in the `bundleDependencies` or `bundledDependencies` of a `package.json`) and not the rest, and one scanner run reads at most 200,000 declarations over all files and ecosystems; the 5000-entry limit above is unchanged and applies to what is kept. *JSON structure.* Before a `package.json`, a `package-lock.json` or a PHP file is parsed, one pass over the text counts its JSON containers (objects and arrays outside string literals), its members (the `:` that separates an object key from its value, outside string literals and inside a container; the members of an object inside an array count as much) and its nesting depth: a file with more than 100,000 containers or 100,000 members (a `composer.lock`: 800,000 of each), one nested deeper than 256 levels, or one whose containers would take the scanner run past 1,000,000 of them, or its members past 2,000,000 of them in all, is not parsed either; every parse allocates again, so a file a run reads twice is counted twice. *Text length.* A package name or a version constraint over 1024 characters and a locked version over 256 characters are left out, in every ecosystem (npm keeps its shorter limits for names), and so is an array or object where a `composer.json` expects a constraint. Nothing is cut: a cut name or version would be another name or version. The license text of a registry answer (npm, Python, Java, Rust and PHP) is bounded at 256 characters as well, and unlike a version it is stored truncated, before it is classified and stored, and the scan is not degraded by it (PyPI carries whole license texts, so a note would keep the success time of every repository that uses them from advancing); a text up to the bound is stored byte-identical. A Go proxy version list carries the same 256-character version bound: a longer version is left out of the version pick and never parsed (`go versions: over 256 characters, skipped`). *Steps.* Work that pairs two lists (workspace patterns with directories, for npm and Cargo; Cargo requirements with the versions a `Cargo.lock` holds) is counted in steps, 10,000,000 per scanner run over all ecosystems, and so is looking a declaration of an npm workspace member up in the root lockfile, which builds and tries one key for the member, one for each of its parent folders and one for the root: a step for every character of every key it tries. Matching the Packagist advisory ranges takes steps too: 8 for every character of a range, and for every installed version tried against it one per contiguous part of the range and part of the version. A run that needs exactly that many is complete. Past it nothing is guessed: the remaining Cargo requirements stay as declared, a crate whose workspace membership was not decided is resolved against no lock, an npm workspace list that was not matched to the end proves no member, and a member declaration the budget did not reach is queried at the version its own manifest declares instead of the locked one. A Cargo requirement of more than 32 comparators, or past 300,000 characters of resolved requirements in one scan, also stays as declared, and a `Cargo.toml` more than 16 directories below the repository root, or one whose `Cargo.lock` is not among the first 256 of the scan, is resolved against no lock. *What a limit does to the result.* What a limit turns away counts as unread, so a lockfile over a limit is treated as absent by the lock resolution and the npm narrow override. That does not only remove findings: a dependency whose lock was turned away is queried at the version or floor its manifest declares instead of the locked version, which can add findings or change them. In every case the scan is degraded (no success time), so neither missing nor changed findings look like a fix. The reason names the ecosystem and the limit, never a path, a package name or other text of the repository, for example `npm files over the size limit: a file over 1048576 bytes was not read`, `php files over the scan size limit: a file past 16777216 bytes of content in the scan was not read`, `python declarations over the file limit: the first 20000 declarations of a file were read, the rest was not`, `npm declarations over the scan limit: the first 200000 declarations of the scan were read, the rest was not`, `go versions: over 256 characters, skipped`, `php version constraints: an array or object in place of a version constraint, skipped`, `npm JSON containers over the file limit: a file with more than 100000 JSON containers was not read`, `npm JSON members over the file limit: a file with more than 100000 JSON members was not read`, `npm nesting over the file limit: a file nested deeper than 256 levels was not read`, `npm JSON containers over the scan limit: a file past 1000000 JSON containers of the scan was not read`, `npm JSON members over the scan limit: a file past 2000000 JSON members of the scan was not read`, `rust work over the scan limit: matching and version comparison past 10000000 steps in the scan, the rest was left unresolved`, `rust requirements over the limit: ...` or `rust lockfiles over the limit: ...`. *Readers.* Manifest text that made a reader take quadratic or worse time (a long run of spaces or of unclosed tags in a `pom.xml`, `build.gradle`, `composer.json` constraint, `pyproject.toml` or `requirements.txt`, a long comment line in a `Cargo.toml`, a workspace pattern made of stars) is read in linear time, each locked version is parsed once, and the licence name of a Maven pom from the registry is read in linear time as well. *What the limits do not hold.* They bound what is parsed, resolved and counted, not the time a scan takes, which follows those bounds only loosely. The container, member and depth pre-pass bounds what a `JSON.parse` builds from a file that passes it: at most 100,000 containers and 100,000 members (800,000 of each for a `composer.lock`), so an object of many distinct keys no longer passes uncounted. What it leaves open within the byte limit is the text of the file itself: long strings and numbers are kept as parsed, and a parse holds several times their bytes, so a file of one long string still costs a multiple of its size to hold. And the bounds on a registry answer's text (license text, Go versions) do not shrink the answer itself: a long license text inside a response that is within the site's byte cap still costs its full length in the fetch and the parse; what is bounded is what the scan classifies, keys and stores.
- **A degraded run keeps its partial result and its marker.** When a source
  cannot be read (a revoked GitHub token, a GitHub, OSV or Packagist outage, a
  rate limit, a Packagist answer or record in an unexpected form) the scanner still stores what it did find and completes its scan
  row, but the run is marked degraded instead of successful: the per-scanner
  failure marker shows, and the scanner's last-success time does not advance.
  The dashboard's in-page "last scanned" time is taken from completed scan
  rows, so it still moves after a degraded scan; read the marker beside it (the marker
  updates after a page reload).
  A repository the token can no longer read (deleted, or access lost) is marked
  degraded too: when the git tree or the root listing answers 404, one repository
  lookup confirms whether the repository itself is gone.
  The scan row carries the reason: `Scan.degradedReason` holds the unreadable
  sources, or the dependency entry limit note, of a degraded run (cut to 500
  characters; at most five reasons are kept, further ones appear only as a
  `+N more` count) and is null when every source was read and no limit was hit. It is exposed as an additive `degradedReason` key by the
  `scan.completed` webhook payload, `POST /api/scan` (still `status: completed`),
  `GET /api/scan` and the MCP `depsight_rescan` answer, so a consumer can tell that
  a completed scan is partial. Which scan counts as the latest is unchanged.
  Two things stay a normal result and are not marked: a source that answered
  "nothing here" (no manifest, a repository without commits,
  Dependabot alerts not enabled) and a single package whose registry lookup
  failed, which stays an unknown or needs-review row for that package.
- **Go licenses are not detected.** Every Go module is reported as `UNKNOWN`
  and needs review, so the copyleft check never flags a Go dependency,
  `LICENSE_DENY` flags one only when `UNKNOWN` is on its deny list, and
  `LICENSE_ALLOW_ONLY` flags every Go dependency unless `UNKNOWN` is on its
  allow list.
- **CVE scanning does not count Dependabot alerts GitHub auto-dismissed.**
  The Dependabot channel (`lib/cve/github-advisories.ts`) fetches only
  `state: 'open'` alerts. GitHub's "Dismiss low impact issues for
  development-scoped dependencies" auto-triage preset is **on by default for
  public repos** and **opt-in for private repos** (no settings-read API
  exists to confirm a specific repo's configuration; this is GitHub's
  documented default, not something verified per repo). An alert it
  dismisses is never `open`, so the Dependabot channel never returns it —
  not marked, not tiered, simply absent from that channel. This is a
  deliberate choice, not a bug to fix by counting `auto_dismissed` the same
  as `open`: GitHub's own classification already distinguishes "low impact
  on a dev-only dependency" from an actually open finding, and blending the
  two would misrepresent what "open" means in the dashboard.
  - Because the preset's default depends on repo **visibility**, not repo
    content, the same advisory can be `open` on a private repo and
    `auto_dismissed` on a public one with the identical dependency — a
    difference in depsight's counts between two repos can reflect that
    default, not a difference in actual exposure.
  - depsight's independent OSV channel queries the UNION of DIRECT manifest
    dependencies (`dependencies` + `devDependencies`) on lockfile-resolved
    versions, dev and prod alike (`lib/manifest-discovery.ts`). For npm, a
    repository of separate projects that each carry their own
    `package-lock.json` is also queried at the version each manifest's own
    lockfile installs, and so is an npm workspace whose root
    `package-lock.json` proves its members (see below) at the top-level
    version that lockfile installs for a root or member `dependencies` or
    `devDependencies` declaration: a package installed at different versions in different
    projects is queried at each installed version (a project's `dependencies`,
    `devDependencies`, `optionalDependencies` and `peerDependencies` all count,
    since `npm ci` installs them; a peer marked optional in
    `peerDependenciesMeta` counts when the lockfile lists it, a bundled name
    carries no range and never adds a query of its own), and the repository-wide
    entry for it (a manifest floor that no project installs) is removed only
    when everything the scan reads is positively accounted for and no
    `package-lock.json` the scan reads installs it (vendored, build and fixture
    directories are not read); anything that cannot be read or checked keeps the
    entry. That needs a complete git tree; none of the files `yarn.lock`,
    `pnpm-lock.yaml`, `bun.lock`, `bun.lockb`, `npm-shrinkwrap.json`,
    `deno.lock`, `.npmrc`, `pnpm-workspace.yaml`, `.yarnrc.yml` and
    `.pnpmfile.cjs`; no `packageManager` or `devEngines.packageManager` field in
    a manifest the scan reads; every `package.json` the scan reads locked (a
    `package-lock.json` of its own, lockfileVersion 2 or 3, that lists each of its
    dependencies, dev, optional and non-optional peer dependencies in the
    declared range, judged as npm judges a lockfile, and in which every entry of
    an overridden name satisfies a plain string override; a project with a
    stale or missing lockfile, or an override that is not a plain string,
    installs something the lockfile does not show; a workspace member is
    locked by the root's lockfile instead, at the entry it resolves each
    declaration from, its own `<folder>/node_modules/<name>` else the root's
    `node_modules/<name>`, and only without `overrides` of its own); for a
    manifest with a `workspaces` key in or above it, a root lockfile that
    proves the membership: lockfileVersion 2 or 3, its root entry recording the
    `workspaces` value of the root package.json unchanged, an entry for each
    member's folder and a `node_modules/<member name>` `link: true` entry
    resolving to exactly that folder, the `workspaces` patterns matching the
    folder as npm matches them (literal paths, `*`, `**`, `!` negation in npm's
    order, a trailing slash, a leading `./`; the patterns only demote a linked
    folder, never prove one, and a pattern of any other syntax demotes
    nothing), every link entry of the lockfile resolving to such a linked
    folder, every
    dependency spec the scan reads (the four dependency maps and every value
    inside `overrides`, and the spec after the package name in an `overrides`
    key such as `t@file:tools/t`, of every `package.json`, and the same maps of
    every entry of a workspace root's lockfile) a registry range, version,
    dist-tag or `npm:` alias (any other spec, such as `file:`,
    `link:`, `workspace:`, a path in any spelling, git, a URL or a tarball, can
    install a folder as a project of its own with the lockfile shape of a
    member, so one anywhere leaves every workspace root unproven; the specs
    that go through `semver` share one budget of 2,000,000 characters, beyond
    which no root is proven; a folder the root lockfile still links after it
    left the `workspaces` patterns, or after a `file:` spec became a registry
    range, is no member because the patterns do not match it: `npm ci` at the
    root installs it from the root lockfile, but `npm install` inside that
    folder installs it on its own without a lockfile, so it keeps the floor and
    nothing in the repository drops), and a
    link that satisfies a declared range only where the member's package.json
    version (equal to its folder entry's) is in that range; in a workspace only
    `dependencies` and `devDependencies` declarations that resolve the root's
    top-level entry are narrow, so an optional, peer, bundled or aliased
    declaration, a copy under a member's own folder (members installing
    different versions) or under a folder between keeps the floor;
    every declaring manifest's lockfile satisfying its declared range; and every
    lockfile entry that names a package carrying a semver version (a git,
    tarball or `file:` version makes the name unknown, and an unknown name is
    kept); no lockfileVersion 1 lockfile anywhere (npm takes each package's
    dependency edges from the registry, not from the lockfile, so it proves
    nothing); and no
    lockfile entry with a `dependencies`, `optionalDependencies` or
    `peerDependencies` edge (a peer the entry marks optional in
    `peerDependenciesMeta` excepted) to a name the same lockfile has no entry
    for, since `npm install` resolves such an edge from the registry (entries
    marked `inBundle` and names the entry lists in `bundleDependencies` are
    exempt; an edge's range is not compared with the held version). The
    removal guarantees no under-reporting for an install that honours the
    lockfiles: `npm ci`, or `npm install` on a lockfile with no missing or
    invalid edge. Outside that guarantee are `npm install` on a lockfile whose
    transitive edges are inconsistent, a git or `file:` dependency changed
    without updating the lockfile, the contents of a bundling optional package
    that the lockfile was written without unpacking (on another platform),
    command line flags, a user or global npmrc, the environment and the state
    of the registry. A workspace
    member in a vendored, build or fixture directory is not read, so the root
    lockfile's link to it is unproven and the whole workspace keeps every
    repository-wide entry. A workspace manifest the root lockfile does not
    prove (lockfileVersion 1, a missing root lockfile, a `workspaces` value it
    does not record, a member it does not list, a member that is a workspace
    root itself, a dependency spec that is no registry spec anywhere the scan
    reads, a member folder nested deeper than 16 folders or longer than 256
    characters) adds nothing, and one below the root keeps every
    repository-wide entry; repositories with another
    package manager's lockfile and truncated trees keep the
    repository-wide result. The repository-wide query for a name is one
    version, so it is widened for declarations it may not stand for (nothing
    already queried is removed): a `dependencies` or `devDependencies`
    declaration with a plain semver range that the merged lockfile version
    does not satisfy (root `^8.3.0` locked at 8.3.5, `docs/` `^6.0.0` without
    a lockfile) is also queried at its range's lowest version, and a
    declaration with no range to compare (`latest` or another tag, a git or
    `file:` spec, `*`) has every version any lockfile records for the name
    queried, nested copies included (lockfileVersion 2 or 3 and `yarn.lock`;
    a lockfileVersion 1 lockfile is read top-level only). For a name the
    lockfiles resolve ambiguously, or that no lockfile resolves, every version
    any lockfile records for the name is queried (a nested transitive copy in
    one `package-lock.json` is enough to make a name ambiguous, and is queried
    under that name, although another package installs it), and a plain-range
    declaration adds its floor only when no recorded version satisfies its
    range, or when no lockfile records the name (a `yarn.lock` with vite 8.3.5
    and 7.3.7, root `^8.3.0`, `docs/` `^6.0.0` queries vite 6.0.0, 7.3.7 and
    8.3.5; plain range: a spec `semver.validRange` accepts that is not a
    wildcard, floor: the exact version after the operator, else the lowest
    version the range admits). A recorded version counts no matter which
    package or project installs it (there is no per-declarer provenance), so
    a declarer whose range one recorded copy satisfies is not queried at its
    floor even if it installs another version. A project that declares a range the
    resolved version satisfies but installs another version, and a name
    declared only in `optionalDependencies`, `peerDependencies` or
    `bundleDependencies` without a lockfile, are not covered. It is not a
    backstop for a TRANSITIVE-only package (outside that query set, e.g. a
    dependency pulled in only via another devDependency) — that gap is
    structural, not a bug. For a DIRECT dependency, OSV remains in scope and
    a matching advisory can still reach the merged counts
    (`lib/cve/merge.ts`) even when Dependabot auto-dismissed the same
    finding.
  - Cross-check per repo: `gh api --paginate "repos/<owner>/<repo>/dependabot/alerts?state=auto_dismissed&per_page=100"`.
    An empty result is the common case and does not by itself mean the blind
    spot does not apply to that repo. See the cve-sweep skill
    (`.claude/skills/cve-sweep/SKILL.md`) for the full two-channel discovery
    procedure and each channel's blind spots.
- **A scan that reports 0 advisories does not rule out a vulnerable transitive
  dependency.** The OSV channel queries only direct manifest dependencies (see
  the OSV note above; PHP with a `composer.lock` is the exception, its locked
  transitive packages are asked about), so outside that case a package that a
  repository installs only transitively, for example a runtime helper of a direct dependency or a dev
  dependency of a test tool, can reach depsight through the Dependabot channel
  alone. GitHub raises Dependabot alerts asynchronously, some hours after an
  advisory is published, not at the same moment for every repository, and not
  necessarily for every affected repository; depsight reports only an alert
  that exists and is `open` when the scan runs. Before such an alert exists,
  or when none is raised, a scan shows 0 for a repository whose lockfile
  installs a vulnerable version, and depsight cannot tell that repository from
  a clean one. This is a structural gap, not a scan defect: closing it would need a
  scanner that resolves transitive lockfile entries itself.
  - Mitigation: after triage, run a fleet lockfile scan on the checkouts of the
    tracked repositories. Audit every lockfile, not only the root one
    (`git ls-files '*package-lock.json'`, then
    `npm audit --package-lock-only --audit-level=moderate` in each directory),
    and read a finding depsight does not list as this gap, not as a scan defect.
  - Dependabot cross-check: the `state` parameter of the alerts list takes a
    comma-separated list of `open`, `fixed`, `dismissed` and `auto_dismissed`.
    `state=all` is not a value; the endpoint answers an empty array instead
    of an error, so an empty answer proves nothing. To see whether GitHub ever
    raised an alert for an advisory, list every state:
    `gh api --paginate "repos/<owner>/<repo>/dependabot/alerts?state=open,fixed,dismissed,auto_dismissed&per_page=100"`.

## Reporting and export

- **SBOM export** in CycloneDX 1.4 format.
- **Repository export** (download as zip; missing scans can be run first, see `POST /api/export` in [docs/api.md](api.md)).
- **Cross-repo comparison** and team health overview.

## Scores

- **Risk score** (per CVE scan): `min(100, round(10 * critical + 5 * high + 2 * medium + 0.5 * low))` over all advisories of the scan, all sources merged, so ten CRITICAL advisories already reach 100. Acknowledged and ignored findings still count (see Per-finding triage above). The overview groups repositories by risk score: 70 and above is high, 40 to 69 medium, below 40 low.
- **Health score** (per repository, overview): 100, minus half the risk score, minus 5 per license issue (at most 20), minus up to 30 for the share of outdated dependencies, minus a CI penalty, clamped to 0 to 100.

## Workflow integrations

- **GitHub OAuth** login and repository discovery.
- **PR integration** with automatic CVE comments: the dashboard's PR scan button, or a GitHub `pull_request` webhook (HMAC-verified under a per-repository secret, `opened` and `synchronize`) that scans tracked repositories automatically. Setup is in [docs/configuration.md](configuration.md#pr-scan-webhook-optional). The comment lists the open Dependabot alerts that were not in the repository's latest completed CVE scan (see [What the PR scan compares](configuration.md#pr-scan-webhook-optional)); it does not analyse the pull request's diff.
- **Webhook and Slack notifications.** Webhooks subscribe to `cve.critical`, `cve.high` and `scan.completed`; the two CVE events carry only CRITICAL and HIGH advisories and repeat on every CVE scan while such advisories stay open. Payloads, headers and the signature are described in [Outgoing webhooks](api.md#outgoing-webhooks). Slack delivers when a scan's worst advisory reaches the configured minimum severity (CRITICAL, HIGH, MEDIUM or LOW), so a MEDIUM or LOW minimum also posts MEDIUM or LOW findings; the message lists the most severe advisories first and adds a Mittel or Niedrig count field when MEDIUM or LOW rows are listed. The `scan.completed` payload carries `degradedReason` (null unless the scan was degraded, see Known limitations).
- **Dependabot integration:** status check, enable per-repo, bulk-enable across all repos.

## Policy engine

Custom CVE, license and dependency rules: a license deny list or allow list, a minimum CVE severity, a maximum dependency age, and a per-package minimum version. Each enabled policy is evaluated against a scan and reports violations (at most the 100 oldest enabled policies are read; one user can hold at most 100 policies, see [Rate limits](api.md#rate-limits)). There is no waiver or exception mechanism. See the `/api/policies` and `/api/policies/[id]` endpoints in [docs/api.md](api.md).

Supported policy types are `LICENSE_DENY`, `LICENSE_ALLOW_ONLY`, `CVE_MIN_SEVERITY`, `DEPENDENCY_MAX_AGE` and `DEPENDENCY_MIN_VERSION` (`lib/policy/engine.ts`). Every type is evaluated per scan against the licenses, advisories or dependency ages/versions of that scan.

`DEPENDENCY_MIN_VERSION` expresses a per-package minimum version floor (rule shape `{ package: string, minVersion: string }`, e.g. "package X must resolve to at least version Y"). It compares each matching dependency's installed version from the scan against the floor with semver; installed versions that are not valid semver (a git ref, a `workspace:*` reference, a range) are skipped and counted as unparseable rather than reported as a violation. Because those installations are silently excluded rather than treated as violations, a policy can report clean without having actually checked every installation of the target package (a monorepo where every install uses the workspace protocol is a common case, not an edge case); the evaluator logs a server-side warning when this happens, but the policy result itself does not reflect it. A pre-release of the floor version (e.g. `8.5.18-beta.1` against a floor of `8.5.18`) sorts below the floor under semver ordering and is therefore reported as a violation; this is intended behavior. The `minVersion` must itself be a valid semver version — this is validated when the policy is created or updated, not only at evaluation time. `package` must be a lowercase npm-style package name (optionally scoped, such as `@babel/core`). Names in other formats, such as Maven `group:artifact` coordinates, Go module paths or Composer `vendor/name` packages, are rejected with 400, so this policy type cannot target Java, Go or PHP dependencies.

Every policy type has its rule shape validated when a policy is created or updated (`POST /api/policies`, `PUT /api/policies/[id]`); a rule that does not fit its type is rejected with a 400 and a message naming the field. The shapes are `{ deniedLicenses: string[] }` for `LICENSE_DENY`, `{ allowedLicenses: string[] }` for `LICENSE_ALLOW_ONLY`, `{ minSeverity: Severity }` for `CVE_MIN_SEVERITY` (`CRITICAL`, `HIGH`, `MEDIUM`, `LOW` or `UNKNOWN`, uppercase) and `{ maxAgeDays: number }` for `DEPENDENCY_MAX_AGE`. The license arrays are additionally size-bounded at write time: at most 200 entries, each at most 128 characters; over either bound the answer is a 400 naming the bound. A `PUT` is validated against the resulting type and rule pair, so changing only `type` re-checks the stored rule against the new type. Policies stored before this validation existed are not migrated or rejected: every evaluation logs a server-side `[policy] ... has a malformed rule` warning for each stored row whose rule fails its type's shape check (this includes a stored license array that exceeds the entry or length bound, since those bounds are checked at write time only), and evaluation itself is unchanged.

## CI Health

Workflow fail rates, build times, flaky-job detection. depsight syncs the GitHub Actions run data itself, with the owner's stored GitHub token: on the auto-scan cron, after a scan-all, from the CI Health tab, or through `POST /api/ci/sync`. See [CI Health](configuration.md#ci-health-github-actions-sync) for the details.

## MCP server

Queries (CVEs, licenses, deps, policies, CI analytics), SBOM export, and a scan-trigger tool exposed to Claude and other agents via [`mcp/`](../mcp/README.md); read-only apart from the scan trigger.

## Settings

- **API token management:** mint, view-once, and revoke `dsat_` API tokens from the Settings page, choosing a `READ` (read-only, preselected on the page) or `WRITE` (read and write) scope at creation time, while `POST /api/tokens` without a scope creates a `WRITE` token; a `READ` token gets 403 on the policy write routes (`POST`/`PUT`/`DELETE`), on `PUT`/`DELETE /api/advisory-state`, on the scan-triggering POSTs and on `POST /api/ci/sync`. Which endpoints accept a token at all is listed in [docs/api.md](api.md).
- **Outgoing webhooks:** add webhooks for the `cve.critical`, `cve.high` and `scan.completed` events and see whether each is enabled. The page cannot enable, disable or delete a webhook; only `PATCH` and `DELETE /api/webhooks/[id]` from a signed-in session do, see [Outgoing webhooks](api.md#outgoing-webhooks).
- **Slack:** a Slack incoming-webhook URL, an optional channel and the minimum severity that triggers a message, see Workflow integrations above.
- **PR scan webhook secrets:** generate, rotate and remove the per-repository secret, and choose whether fork pull requests are scanned, see [PR scan webhook](configuration.md#pr-scan-webhook-optional).
- **UI language switch:** English / German. The UI starts in German until a language is chosen. PR comments, Slack messages and policy violation messages are always in German.

## Operational

- **Health check endpoint:** `GET /api/health` returns service status.
