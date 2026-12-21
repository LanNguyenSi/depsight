import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { DepsightClient } from "../client.js";
import { errResult, ok, type ThirdPartyFields } from "./shared.js";

/** License texts are declared by package authors and also serve as the keys of
 *  `summary`; package names and versions come from the manifests. */
const THIRD_PARTY_FIELDS: ThirdPartyFields = [
  "licenses[].license",
  "licenses[].packageName",
  "licenses[].version",
  "summary (keys)",
];

export function registerLicenseTools(
  server: McpServer,
  client: DepsightClient,
): void {
  server.tool(
    "depsight_get_license_report",
    "Get the license-compatibility report for a repo: per-package licenses, compatibility flags, policy violations, and totals.",
    {
      repoId: z
        .string()
        .min(1)
        .describe("The depsight repo ID. Get it from depsight_list_repos (repoId field, not id)."),
    },
    async ({ repoId }) => {
      try {
        const data = await client.getLicense(repoId);
        return ok(data, THIRD_PARTY_FIELDS);
      } catch (e) {
        return errResult(e, THIRD_PARTY_FIELDS);
      }
    },
  );
}
