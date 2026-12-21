import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { DepsightClient } from "../client.js";
import { errResult, ok, type ThirdPartyFields } from "./shared.js";

/** Policy names and rule strings are written by depsight users; the affected
 *  packages are named by package authors. */
const LIST_THIRD_PARTY_FIELDS: ThirdPartyFields = [
  "policies[].name",
  "policies[].rule (strings)",
];

const EVALUATE_THIRD_PARTY_FIELDS: ThirdPartyFields = [
  "violations[].policyName",
  "violations[].message",
  "violations[].affectedPackages[]",
];

export function registerPolicyTools(
  server: McpServer,
  client: DepsightClient,
): void {
  server.tool(
    "depsight_list_policies",
    "List the user's configured policies (license, CVE and dependency rules). Returns each policy's name, type (LICENSE_DENY, LICENSE_ALLOW_ONLY, CVE_MIN_SEVERITY, DEPENDENCY_MAX_AGE, DEPENDENCY_MIN_VERSION), rule object, severity, and enabled flag. Use this before depsight_evaluate_policy to see which policies are active.",
    {},
    async () => {
      try {
        const data = await client.listPolicies();
        return ok(data, LIST_THIRD_PARTY_FIELDS);
      } catch (e) {
        return errResult(e, LIST_THIRD_PARTY_FIELDS);
      }
    },
  );

  server.tool(
    "depsight_evaluate_policy",
    "Evaluate the user's enabled policies (LICENSE_DENY, LICENSE_ALLOW_ONLY, CVE_MIN_SEVERITY, DEPENDENCY_MAX_AGE, DEPENDENCY_MIN_VERSION) against a specific scan. Read-only — does not mutate state. Returns the violations with affected packages.",
    {
      scanId: z
        .string()
        .min(1)
        .describe(
          "The scan ID to evaluate. Get it from depsight_get_cves (scan.id) or depsight_get_deps (scanId).",
        ),
    },
    async ({ scanId }) => {
      try {
        const data = await client.evaluatePolicy(scanId);
        return ok(data, EVALUATE_THIRD_PARTY_FIELDS);
      } catch (e) {
        return errResult(e, EVALUATE_THIRD_PARTY_FIELDS);
      }
    },
  );
}
