import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { DepsightClient } from "../client.js";
import { errResult, ok, type ThirdPartyFields } from "./shared.js";

/** Text in the result that outsiders write: workflow, job and branch names come
 *  from workflow files and repositories, repository names from the repository
 *  owners, commit ids from the runs GitHub reports. */
const THIRD_PARTY_FIELDS: ThirdPartyFields = [
  "data[].name",
  "data[].workflowName",
  "data[].jobName",
  "data[].repoFullName",
  "data[].jobs[].jobName",
  "data[].jobs[].name",
  "data[].shaRetryExamples[]",
  "data[].byBranch (keys)",
  "summaries[].repoFullName",
  "summaries[].owner",
  "summaries[].name",
  "summaries[].topBottleneck",
];

export const ciPeriodSchema = z.literal([1, 7, 30]).optional();

export function registerCiTools(
  server: McpServer,
  client: DepsightClient,
): void {
  server.tool(
    "depsight_ci_analytics",
    "GitHub Actions CI insights. When `repoId` is provided, returns per-repo data for the chosen analytics `type` (fail-rate / build-times / flaky / bottleneck). When `repoId` is omitted, returns cross-repo health summaries across all tracked repos.",
    {
      repoId: z
        .string()
        .optional()
        .describe(
          "Optional: the depsight repo ID (repoId field, not id). Omit to get cross-repo summaries.",
        ),
      type: z
        .enum(["fail-rate", "build-times", "flaky", "bottleneck"])
        .optional()
        .describe(
          "Analytics type (repo-scoped only, default fail-rate). Ignored for cross-repo queries.",
        ),
      period: ciPeriodSchema.describe("Lookback window in days. Default 30."),
    },
    async ({ repoId, type, period }) => {
      try {
        const resolvedPeriod = period ?? 30;

        if (!repoId) {
          const data = await client.getCiAnalyticsCrossRepo(resolvedPeriod);
          return ok(data, THIRD_PARTY_FIELDS);
        }

        const data = await client.getCiAnalytics(
          repoId,
          type ?? "fail-rate",
          resolvedPeriod,
        );
        return ok(data, THIRD_PARTY_FIELDS);
      } catch (e) {
        return errResult(e, THIRD_PARTY_FIELDS);
      }
    },
  );
}
