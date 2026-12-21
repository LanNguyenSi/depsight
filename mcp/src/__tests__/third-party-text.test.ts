import { describe, it, expect } from "vitest";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { TOOL_REGISTRARS } from "../server.js";
import type { DepsightClient } from "../client.js";
import type { ToolResult } from "../tools/shared.js";

// New file because no other test file drives every registered tool: this one
// walks TOOL_REGISTRARS with a client whose responses and errors are hostile
// and checks the one contract all of them share, whatever a tool's own code
// does with the response.

type Handler = (args: Record<string, unknown>) => Promise<ToolResult>;

const FORBIDDEN = /[\p{Cc}\p{Cf}\u2028\u2029]/u;
const LIMIT = 4096;
const TAIL = "\u202e\n\u200b evil";
const SHORT_KEY = "k\u2028\u200b\nk";
const LONG_KEY = "L" + "y".repeat(LIMIT + 50);

/** Copy of a clean payload where every string carries hostile characters and
 *  every object gains two hostile keys (one with controls, one overlong) whose
 *  values are hostile too. Keys the handlers read stay as they are. */
function taint(value: unknown): unknown {
  if (typeof value === "string") return value + TAIL;
  if (Array.isArray(value)) return value.map(taint);
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = taint(v);
    out[SHORT_KEY] = "short" + TAIL;
    out[LONG_KEY] = "v".repeat(LIMIT + 50);
    return out;
  }
  return value;
}

type CallSpec = {
  label: string;
  args: Record<string, unknown>;
  /** Client method to its clean payload; an Error value makes it reject. */
  client: Record<string, unknown>;
  /** The result holds no object that takes the hostile keys. */
  scalarOnly?: true;
};

type ToolSpec = {
  name: string;
  /** One field the tool's notice must name (its documented third-party text). */
  field: string;
  calls: CallSpec[];
};

const REPO_ENTRY = { id: 7, name: "n", fullName: "o/n", description: "d", owner: { login: "o" } };
const SUMMARY_ROW = { repoId: "r", fullName: "o/n", owner: "o", name: "n", scannerStatus: { cve: { error: "e" } } };
const OVERVIEW = { repos: [SUMMARY_ROW], aggregate: { totalRepos: 1 }, topRiskyRepos: [SUMMARY_ROW], mostOutdated: [SUMMARY_ROW] };
const CVE_SCAN = {
  scan: {
    id: "s1",
    degradedReason: "OSV: down",
    advisories: [
      { id: "GHSA-1", severity: "HIGH", summary: "sum", packageName: "p", state: { note: "n", setBy: "u" } },
    ],
  },
};
const RESCAN_CVE = { scanId: "c1", status: "completed", dependabotDisabled: false, degradedReason: "x".repeat(LIMIT + 50) };
const RESCAN_DEPS = { scanId: "d1", summary: { total: 3 } };

const TOOLS: ToolSpec[] = [
  {
    name: "depsight_list_repos",
    field: "repos[].description",
    calls: [
      {
        label: "list with tracked ids",
        args: {},
        client: { listRepos: { repos: [REPO_ENTRY] }, getTrackedRepoIds: { repos: [{ repoId: "r", githubId: 7 }] } },
      },
    ],
  },
  { name: "depsight_get_overview", field: "repos[].scannerStatus.*.error", calls: [{ label: "overview", args: {}, client: { getOverview: OVERVIEW } }] },
  { name: "depsight_get_cves", field: "scan.advisories[].summary", calls: [{ label: "scan", args: { repoId: "r" }, client: { getScan: CVE_SCAN } }] },
  {
    name: "depsight_get_deps",
    field: "dependencies[].name",
    calls: [{ label: "deps", args: { repoId: "r" }, client: { getDeps: { summary: { total: 1 }, dependencies: [{ name: "p", installedVersion: "1" }] } } }],
  },
  {
    name: "depsight_get_license_report",
    field: "summary (keys)",
    calls: [{ label: "license", args: { repoId: "r" }, client: { getLicense: { summary: { MIT: 1 }, licenses: [{ packageName: "p", license: "MIT" }] } } }],
  },
  { name: "depsight_get_history", field: "repoName", calls: [{ label: "history", args: { repoId: "r" }, client: { getHistory: { repoName: "o/n", history: [{ riskScore: 1 }] } } }] },
  { name: "depsight_list_policies", field: "policies[].name", calls: [{ label: "policies", args: {}, client: { listPolicies: { policies: [{ name: "p", rule: { deny: ["GPL"] } }] } } }] },
  {
    name: "depsight_evaluate_policy",
    field: "violations[].message",
    calls: [{ label: "violations", args: { scanId: "s" }, client: { evaluatePolicy: { violations: [{ policyName: "p", message: "m", affectedPackages: ["a"] }], count: 1 } } }],
  },
  {
    name: "depsight_ci_analytics",
    field: "data[].jobName",
    calls: [
      { label: "repo scoped", args: { repoId: "r", type: "flaky" }, client: { getCiAnalytics: { type: "flaky", period: 30, data: [{ jobName: "j", workflowName: "w" }] } } },
      { label: "cross repo", args: {}, client: { getCiAnalyticsCrossRepo: { period: 30, summaries: [{ repoFullName: "o/n", topBottleneck: "j" }] } } },
    ],
  },
  {
    name: "depsight_get_sbom",
    field: "vulnerabilities[].description",
    calls: [{ label: "sbom", args: { repoId: "r" }, client: { getSbom: { bomFormat: "CycloneDX", components: [{ name: "p" }], vulnerabilities: [{ id: "v", description: "d" }] } } }],
  },
  {
    name: "depsight_rescan",
    field: "degradedReason",
    calls: [
      { label: "cves", args: { repoId: "r" }, client: { rescan: RESCAN_CVE }, scalarOnly: true },
      { label: "deps", args: { repoId: "r", target: "deps" }, client: { rescanDeps: RESCAN_DEPS } },
      { label: "all", args: { repoId: "r", target: "all" }, client: { rescan: RESCAN_CVE, rescanDeps: RESCAN_DEPS } },
      {
        label: "all, partial failure",
        args: { repoId: "r", target: "all" },
        client: { rescan: RESCAN_CVE, rescanDeps: new Error(`evil HTTP 500: {"a":"b\u202e\n${"q".repeat(LIMIT + 50)}"}`) },
        scalarOnly: true,
      },
    ],
  },
];

const METHODS = [
  "listRepos", "getTrackedRepoIds", "getOverview", "getScan", "getDeps", "getLicense", "getHistory",
  "listPolicies", "evaluatePolicy", "getCiAnalytics", "getCiAnalyticsCrossRepo", "getSbom", "rescan", "rescanDeps",
];

/** A client where each listed method answers with the tainted payload (or
 *  rejects with the given Error) and every other method rejects. */
function fakeClient(answers: Record<string, unknown>, rejectAll: Error | null): DepsightClient {
  const client: Record<string, unknown> = {};
  for (const method of METHODS) {
    client[method] = async () => {
      if (rejectAll) throw rejectAll;
      const answer = answers[method];
      if (answer instanceof Error) throw answer;
      if (answer === undefined) throw new Error(`unexpected client call ${method}`);
      return taint(answer);
    };
  }
  return client as unknown as DepsightClient;
}

/** The handlers the registrars register, by tool name, for one fake client. */
function registeredHandlers(client: DepsightClient): Map<string, Handler> {
  const handlers = new Map<string, Handler>();
  const recordingServer = {
    tool: (name: string, _desc: string, _schema: unknown, cb: Handler) => {
      handlers.set(name, cb);
    },
  } as unknown as McpServer;
  for (const register of TOOL_REGISTRARS) register(recordingServer, client);
  return handlers;
}

/** Every string (values and keys) of a parsed JSON document. */
function allStrings(value: unknown, into: string[] = []): string[] {
  if (typeof value === "string") into.push(value);
  else if (Array.isArray(value)) value.forEach((v) => allStrings(v, into));
  else if (typeof value === "object" && value !== null) {
    for (const [k, v] of Object.entries(value)) {
      into.push(k);
      allStrings(v, into);
    }
  }
  return into;
}

function expectContract(result: ToolResult, field: string, scalarOnly: boolean): void {
  expect(result.content).toHaveLength(2);
  expect(result.content.map((b) => b.type)).toEqual(["text", "text"]);
  const strings = allStrings(JSON.parse(result.content[0].text));
  expect(strings.length).toBeGreaterThan(2);
  expect(strings.filter((s) => FORBIDDEN.test(s))).toEqual([]);
  expect(strings.filter((s) => s.length > LIMIT)).toEqual([]);
  // Not a vacuous pass: the hostile text arrived, cleaned and cut.
  expect(strings.some((s) => s.includes("evil"))).toBe(true);
  expect(strings.some((s) => s.endsWith("…[truncated]"))).toBe(true);
  if (!scalarOnly) expect(strings).toContain("k  k");
  // Structure whitespace aside, the raw text holds no control or format character.
  expect(result.content[0].text.replace(/\n/g, "")).not.toMatch(FORBIDDEN);
  const notice = result.content[1].text;
  expect(notice).toContain(field);
  expect(notice).not.toMatch(FORBIDDEN);
  expect(notice).not.toContain("evil");
}

describe("every registered tool passes its result through the one place", () => {
  it("has a hostile-response row for every registered tool (no unchecked tool)", () => {
    const registered = [...registeredHandlers(fakeClient({}, null)).keys()].sort();
    expect(TOOLS.map((t) => t.name).sort()).toEqual(registered);
    expect(registered).toHaveLength(11);
  });

  const successRows = TOOLS.flatMap((tool) =>
    tool.calls.map((call) => [`${tool.name}: ${call.label}`, tool, call] as const),
  );

  it.each(successRows)("success result of %s", async (_label, tool, call) => {
    const handler = registeredHandlers(fakeClient(call.client, null)).get(tool.name);
    const result = await handler!(call.args);
    expect(result.isError).toBe(call.label === "all, partial failure" ? true : undefined);
    expectContract(result, tool.field, call.scalarOnly === true);
  });

  const errorRows = TOOLS.map((tool) => [tool.name, tool, tool.calls[0]] as const);

  it.each(errorRows)("error result of %s", async (_name, tool, call) => {
    const failure = new Error(`HTTP 500: {"detail":"bad\u202e\r\n${"w".repeat(LIMIT + 50)}"}`);
    const handler = registeredHandlers(fakeClient({}, failure)).get(tool.name);
    const result = await handler!(call.args);
    expect(result.isError).toBe(true);
    expect(result.content).toHaveLength(2);
    const parsed = JSON.parse(result.content[0].text) as { success: boolean; error: string };
    expect(parsed.success).toBe(false);
    expect(parsed.error).not.toMatch(FORBIDDEN);
    expect(parsed.error).toHaveLength(LIMIT);
    expect(parsed.error.startsWith('HTTP 500: {"detail":"bad ')).toBe(true);
    expect(result.content[1].text).toContain(tool.field);
    expect(result.content[1].text).toContain("error.");
  });
});
