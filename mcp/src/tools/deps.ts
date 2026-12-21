import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { DepsightClient } from "../client.js";
import { errResult, ok, type ThirdPartyFields } from "./shared.js";

/** Package names and versions come from the manifests of the repository. */
const THIRD_PARTY_FIELDS: ThirdPartyFields = [
  "dependencies[].name",
  "dependencies[].installedVersion",
  "dependencies[].latestVersion",
];

export function registerDepsTools(
  server: McpServer,
  client: DepsightClient,
): void {
  server.tool(
    "depsight_get_deps",
    "Get the dependency-age report for a repo: which packages are up-to-date, outdated, major-behind, or deprecated, based on the latest dependency scan.",
    {
      repoId: z
        .string()
        .min(1)
        .describe("The depsight repo ID. Get it from depsight_list_repos (repoId field, not id)."),
    },
    async ({ repoId }) => {
      try {
        const data = await client.getDeps(repoId);
        return ok(data, THIRD_PARTY_FIELDS);
      } catch (e) {
        return errResult(e, THIRD_PARTY_FIELDS);
      }
    },
  );
}
