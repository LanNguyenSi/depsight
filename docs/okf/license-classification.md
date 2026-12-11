---
type: invariant
title: License classification - one shared classifier, per-ecosystem preparation
description: classifyLicense, the COPYLEFT_LICENSES set and the needs-review list are defined once in lib/license/classifier.ts and shared by npm, PHP, Java, Python and Rust, so the copyleft set and the fallback list cannot diverge per ecosystem; Java full-name substring matching, PyPI free-text normalization and Rust dual-license reduction stay in the ecosystem files and run before the shared classifier. go.ts skips classification entirely by documented design.
tags: [licenses, ecosystems, classifier]
timestamp: 2026-12-11T18:48:42Z
sources:
  - lib/license/classifier.ts
  - lib/license/detector.ts
  - lib/license/go.ts
  - lib/license/java.ts
  - lib/license/php.ts
  - lib/license/python.ts
  - lib/license/rust.ts
  - lib/scan/work-budget.ts
---

## One shared classifier

`classifyLicense`, the `COPYLEFT_LICENSES` set and the needs-review list (`NEEDS_REVIEW_LICENSES`) are defined once, in `lib/license/classifier.ts` (set at `lib/license/classifier.ts:13-21#"]) as ReadonlySet<string>;"`, needs-review list at `lib/license/classifier.ts:25-30#"'UNLICENSED',"`, function at `lib/license/classifier.ts:43-55#"policyViolation: false, needsReview: false"`). `lib/license/detector.ts` (npm, call at `lib/license/detector.ts:105#"classifyLicense(detectedLicense)"`), `lib/license/php.ts` (`lib/license/php.ts:86#"classifyLicense(detectedLicense)"`), `lib/license/java.ts`, `lib/license/python.ts` and `lib/license/rust.ts` all import it; none keeps its own copy. `lib/license/go.ts:1-36#"needsReview: true,"` has none of this machinery: Go license detection is a documented limitation that always returns `license: 'UNKNOWN', needsReview: true` for every module, because reliable per-module Go license data would require scraping pkg.go.dev or a similar service rather than reading `go.mod`.

The comparison is exact and case-insensitive after trimming: the input is trimmed and upper-cased, then looked up in the copyleft set (20 SPDX ids: the GPL, AGPL and LGPL families, MPL-2.0, EUPL-1.1/1.2, CDDL-1.0/1.1, OSL-3.0, EPL-1.0/2.0), which is a policy violation, and then in the needs-review list. Anything else is compatible. Because there is one copy, adding a license id to the set reaches every ecosystem at once.

## One entry limit per scan

The npm path and the five dedicated scanners cut the dependency list they look up to its first 5000 entries before the first registry request (`lib/license/detector.ts:78#"capDependencyEntries(unionNpmDeps(manifests), 'npm')"`; each of `lib/license/{python,go,java,rust,php}.ts` cuts the collector's list the same way, the Go scanner too although it makes no lookup). A scan holds at most 5000 entries per ecosystem and stores no more rows, and a cut scan is a degraded run (`<ecosystem> dependency entries capped: kept 5000 of <found>`, no package names), so its success time does not advance. On the npm path the union that picks one spec per name parses each distinct spec once and at most 300,000 characters in all (`MAX_NPM_SPEC_CHARS`); a spec past that, or one longer than 16,000 characters, is kept only where no readable range competes for the name, and the run is degraded. A declaration whose package name is over 214 characters gets no row and a `package.json` with an object key over 4,096 characters is not read (`lib/manifest-discovery.ts`, `parseNpmManifest`); both mark the run as degraded, so its result can be incomplete. The manifests are read under the limits every scanner shares (`lib/scan/work-budget.ts`): a manifest over 1 MiB, or past 16 MiB of file content in the run, is not read, a file GitHub serves without content counts as one over the limit, and a parser reads the first 20,000 declarations of a file and 200,000 in the run; each marks the run as degraded. The classifier is unchanged: an entry that is kept is classified exactly as before.

## One needs-review list

Strings that are merely "unclassified, needs review" rather than a violation are the same for every ecosystem: `'UNKNOWN'`, empty, `'SEE LICENSE IN LICENSE'` and `'UNLICENSED'` (`lib/license/classifier.ts:25-30#"'UNLICENSED',"`). Before the shared list existed the five copies had three variants (npm four values, PHP/Python/Rust three without `'SEE LICENSE IN LICENSE'`, Java two without `'UNLICENSED'` either), so the shared list is the union: Java now flags `'UNLICENSED'` and `'SEE LICENSE IN LICENSE'`, and PHP, Python and Rust now flag `'SEE LICENSE IN LICENSE'`, as `needsReview`. `tests/unit/license-classifier.test.ts` runs the same id table through every ecosystem's entry point.

## Each ecosystem prepares the license string before the shared classifier

The preparation stays in the ecosystem files and runs first; the classifier itself does no substring matching or free-text mapping.

`java.ts` matches copyleft licenses by a full-name substring list, `COPYLEFT_NAME_PATTERNS` (`lib/license/java.ts:17-30#"'Open Software License',"`), inside `classifyJavaLicense` (`lib/license/java.ts:36-42#"return classifyLicense(license);"`), which returns the copyleft classification on a substring hit and otherwise defers to the shared `classifyLicense`. This exists because Maven `<license>` blocks commonly carry a human-readable name ("GNU General Public License v2.0") rather than an SPDX identifier, unlike `package.json`'s `license` field or the other ecosystems' manifest formats.

`python.ts` maps PyPI's free-text license strings to SPDX identifiers by exact (case-insensitive) match against a fixed table, `LICENSE_MAP`, in `normalizeLicense` (`lib/license/python.ts:22-81#"return LICENSE_MAP[upper] ?? trimmed;"`), before the shared classifier runs; `resolvePythonLicense` (`lib/license/python.ts:84-87#"return { license, classification: classifyLicense(license)"`) applies them in that order and returns both the normalized value and its classification; the scanner takes the displayed `license` and the classification from that one call (`lib/license/python.ts:149#"const resolved = resolvePythonLicense(rawLicense);"`), and `classifyPythonLicense` (`lib/license/python.ts:90-92#"return resolvePythonLicense(raw).classification;"`) exposes the classification alone. This is exact-match normalization, not substring matching.

The other ecosystems prepare the string in their own ways, none of them free-text normalization or substring matching: `rust.ts` reduces a dual-license `A OR B` expression to its most permissive part as ranked by `PERMISSIVE_RANK` (`lib/license/rust.ts:22-31#"'Zlib': 8,"`) with `selectMostPermissive` (`lib/license/rust.ts:46-62#"return best;"`), inside `resolveRustLicense` (`lib/license/rust.ts:34-37#"return { license, classification: classifyLicense(license)"`), which returns the reduced value and its classification (the scanner uses both from that one call at `lib/license/rust.ts:117#"const resolved = resolveRustLicense(spdxLicense);"`; `classifyRustLicense`, `lib/license/rust.ts:40-42#"return resolveRustLicense(spdxExpression).classification;"`, exposes the classification alone), so `GPL-3.0 OR MIT` is classified as `MIT`, while a pair with no ranked part keeps the first (`GPL-3.0 OR LGPL-3.0` stays `GPL-3.0`); `php.ts` classifies only the first entry of the Composer license array (`lib/license/php.ts:81-86#"const classification = classifyLicense(detectedLicense);"`); `detector.ts` (npm) classifies the registry's `license` string as returned (`lib/license/detector.ts:104-105#"const classification = classifyLicense(detectedLicense);"`). It lists dependencies only: the repository's own license is not looked up and never appears as an entry or a conflict, the same as in the other five ecosystems.

A behavior verified for one ecosystem's entry point (whether anything prepares its input first, and how) does not describe another's without checking that file directly; the claims above were checked against each file's current source as cited, not against every manifest format each ecosystem's registry could return.
