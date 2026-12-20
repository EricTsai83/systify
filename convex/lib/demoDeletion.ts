import { internal } from "../_generated/api";
import type { Doc } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import type { OwnedTable } from "./ownedDocs";
import { rateLimiter, repositoryCostKey, type RateLimitBucket } from "./rateLimit";

// Work from the owner index even for orphaned rows and chats without a
// repository. Every new owner-scoped table must declare its cleanup path.
const BATCH = 12;
type Readers = { [K in OwnedTable]: () => Promise<Doc<K>[]> };

function ownedRows({ db }: MutationCtx, owner: string): Readers {
  return {
    threadShares: () =>
      db
        .query("threadShares")
        .withIndex("by_ownerTokenIdentifier_revokedAt_and_expiresAt", (q) => q.eq("ownerTokenIdentifier", owner))
        .take(BATCH),
    githubOAuthStates: () =>
      db
        .query("githubOAuthStates")
        .withIndex("by_ownerTokenIdentifier", (q) => q.eq("ownerTokenIdentifier", owner))
        .take(BATCH),
    githubInstallations: () =>
      db
        .query("githubInstallations")
        .withIndex("by_ownerTokenIdentifier", (q) => q.eq("ownerTokenIdentifier", owner))
        .take(BATCH),
    imports: () =>
      db
        .query("imports")
        .withIndex("by_ownerTokenIdentifier", (q) => q.eq("ownerTokenIdentifier", owner))
        .take(BATCH),
    sandboxes: () =>
      db
        .query("sandboxes")
        .withIndex("by_ownerTokenIdentifier", (q) => q.eq("ownerTokenIdentifier", owner))
        .take(1),
    jobs: () =>
      db
        .query("jobs")
        .withIndex("by_ownerTokenIdentifier", (q) => q.eq("ownerTokenIdentifier", owner))
        .take(BATCH),
    messageStreams: () =>
      db
        .query("messageStreams")
        .withIndex("by_ownerTokenIdentifier", (q) => q.eq("ownerTokenIdentifier", owner))
        .take(1),
    messages: () =>
      db
        .query("messages")
        .withIndex("by_ownerTokenIdentifier", (q) => q.eq("ownerTokenIdentifier", owner))
        .take(1),
    artifactDrafts: () =>
      db
        .query("artifactDrafts")
        .withIndex("by_ownerTokenIdentifier", (q) => q.eq("ownerTokenIdentifier", owner))
        .take(BATCH),
    artifactVersions: () =>
      db
        .query("artifactVersions")
        .withIndex("by_ownerTokenIdentifier", (q) => q.eq("ownerTokenIdentifier", owner))
        .take(BATCH),
    artifactChunks: () =>
      db
        .query("artifactChunks")
        .withIndex("by_ownerTokenIdentifier", (q) => q.eq("ownerTokenIdentifier", owner))
        .take(100),
    artifactViews: () =>
      db
        .query("artifactViews")
        .withIndex("by_ownerTokenIdentifier_and_repositoryId", (q) => q.eq("ownerTokenIdentifier", owner))
        .take(BATCH),
    artifacts: () =>
      db
        .query("artifacts")
        .withIndex("by_ownerTokenIdentifier", (q) => q.eq("ownerTokenIdentifier", owner))
        .take(BATCH),
    artifactFolders: () =>
      db
        .query("artifactFolders")
        .withIndex("by_ownerTokenIdentifier", (q) => q.eq("ownerTokenIdentifier", owner))
        .take(BATCH),
    repoChunks: () =>
      db
        .query("repoChunks")
        .withIndex("by_ownerTokenIdentifier", (q) => q.eq("ownerTokenIdentifier", owner))
        .take(100),
    repoFiles: () =>
      db
        .query("repoFiles")
        .withIndex("by_ownerTokenIdentifier", (q) => q.eq("ownerTokenIdentifier", owner))
        .take(100),
    repositoryViewerBootstraps: () =>
      db
        .query("repositoryViewerBootstraps")
        .withIndex("by_ownerTokenIdentifier_and_repositoryId", (q) => q.eq("ownerTokenIdentifier", owner))
        .take(BATCH),
    chatHistoryGroups: () =>
      db
        .query("chatHistoryGroups")
        .withIndex("by_ownerTokenIdentifier_and_lastThreadAt", (q) => q.eq("ownerTokenIdentifier", owner))
        .take(BATCH),
    archivedThreadScopes: () =>
      db
        .query("archivedThreadScopes")
        .withIndex("by_ownerTokenIdentifier_and_lastArchivedAt", (q) => q.eq("ownerTokenIdentifier", owner))
        .take(BATCH),
    threads: () =>
      db
        .query("threads")
        .withIndex("by_ownerTokenIdentifier_and_deletionRequestedAt_and_archivedAt", (q) =>
          q.eq("ownerTokenIdentifier", owner),
        )
        .take(BATCH),
    sandboxToolCallLog: () =>
      db
        .query("sandboxToolCallLog")
        .withIndex("by_owner_and_time", (q) => q.eq("ownerTokenIdentifier", owner))
        .take(BATCH),
    sandboxSessions: () =>
      db
        .query("sandboxSessions")
        .withIndex("by_ownerTokenIdentifier_and_startedAt", (q) => q.eq("ownerTokenIdentifier", owner))
        .take(BATCH),
    systemDesignKindRuns: () =>
      db
        .query("systemDesignKindRuns")
        .withIndex("by_owner_and_startedAt", (q) => q.eq("ownerTokenIdentifier", owner))
        .take(BATCH),
    userUsageDailyRollups: () =>
      db
        .query("userUsageDailyRollups")
        .withIndex("by_ownerTokenIdentifier_and_yyyymmdd", (q) => q.eq("ownerTokenIdentifier", owner))
        .take(BATCH),
    userUsageEvents: () =>
      db
        .query("userUsageEvents")
        .withIndex("by_ownerTokenIdentifier_and_yyyymmdd", (q) => q.eq("ownerTokenIdentifier", owner))
        .take(BATCH),
    userUsageProfiles: () =>
      db
        .query("userUsageProfiles")
        .withIndex("by_ownerTokenIdentifier", (q) => q.eq("ownerTokenIdentifier", owner))
        .take(BATCH),
    userUsageCycleRollups: () =>
      db
        .query("userUsageCycleRollups")
        .withIndex("by_ownerTokenIdentifier_and_periodStartMs", (q) => q.eq("ownerTokenIdentifier", owner))
        .take(BATCH),
    userUsageTotals: () =>
      db
        .query("userUsageTotals")
        .withIndex("by_ownerTokenIdentifier", (q) => q.eq("ownerTokenIdentifier", owner))
        .take(BATCH),
    userUsageBudgetPeriods: () =>
      db
        .query("userUsageBudgetPeriods")
        .withIndex("by_ownerTokenIdentifier_and_periodKey", (q) => q.eq("ownerTokenIdentifier", owner))
        .take(BATCH),
    userUsageBudgetReservations: () =>
      db
        .query("userUsageBudgetReservations")
        .withIndex("by_ownerTokenIdentifier_and_periodKey", (q) => q.eq("ownerTokenIdentifier", owner))
        .take(BATCH),
    userPreferences: () =>
      db
        .query("userPreferences")
        .withIndex("by_ownerTokenIdentifier", (q) => q.eq("ownerTokenIdentifier", owner))
        .take(BATCH),
    repositories: () =>
      db
        .query("repositories")
        .withIndex("by_ownerTokenIdentifier", (q) => q.eq("ownerTokenIdentifier", owner))
        .take(BATCH),
    userAccessProfiles: () =>
      db
        .query("userAccessProfiles")
        .withIndex("by_ownerTokenIdentifier", (q) => q.eq("ownerTokenIdentifier", owner))
        .take(BATCH),
  };
}

const userBuckets = [
  "importRequests",
  "systemDesignRequests",
  "chatRequestsPerOwner",
  "githubInstallInitiations",
  "githubRepoAccessChecks",
  "githubRepoListRequests",
  "githubRepoSearchRequests",
  "githubRemoteUpdateChecks",
  "sandboxCostUsdPerUserDaily",
  "llmRequestsPerUserPerMinute",
  "llmConcurrentCallsPerUser",
] satisfies RateLimitBucket[];

type Progress = "more" | "waiting" | "empty";

async function drainSandbox(ctx: MutationCtx, row: Doc<"sandboxes">): Promise<Progress> {
  if (row.remoteId) {
    const linked = await ctx.db
      .query("sandboxes")
      .withIndex("by_remoteId", (q) => q.eq("remoteId", row.remoteId))
      .unique();
    if (linked?._id !== row._id) throw new Error("Ambiguous sandbox owner");
    if (row.status !== "archived") {
      await ctx.runMutation(internal.ops.scheduleSandboxCleanup, { sandboxId: row._id });
      return "waiting";
    }
    const events = await ctx.db
      .query("daytonaWebhookEvents")
      .withIndex("by_remoteId", (q) => q.eq("remoteId", row.remoteId))
      .take(BATCH);
    for (const event of events) await ctx.db.delete(event._id);
    if (events.length === BATCH) return "more";
    const observations = await ctx.db
      .query("sandboxRemoteObservations")
      .withIndex("by_remoteId", (q) => q.eq("remoteId", row.remoteId))
      .take(BATCH);
    for (const observation of observations) await ctx.db.delete(observation._id);
    if (observations.length === BATCH) return "more";
  }
  await ctx.db.delete(row._id);
  return "more";
}

export async function drainDemoBatch(ctx: MutationCtx, token: string): Promise<Progress> {
  const readers = ownedRows(ctx, token);
  for (const table of Object.keys(readers) as OwnedTable[]) {
    const rows = await readers[table]();
    if (!rows.length) continue;
    for (const row of rows) {
      if (row.ownerTokenIdentifier !== token) throw new Error("Mismatched demo owner");
      // The four child tables without an owner column are drained before
      // their parent. Keep the parent while there might be another page.
      if ("remoteId" in row) return await drainSandbox(ctx, row);
      if ("compactedThroughSequence" in row) {
        const chunks = await ctx.db
          .query("messageStreamChunks")
          .withIndex("by_streamId_and_sequence", (q) => q.eq("streamId", row._id))
          .take(BATCH);
        for (const chunk of chunks) await ctx.db.delete(chunk._id);
        if (chunks.length === BATCH) return "more";
      }
      if ("role" in row && table === "messages") {
        const events = await ctx.db
          .query("messageToolCallEvents")
          .withIndex("by_messageId_and_sequence", (q) => q.eq("messageId", row._id))
          .take(BATCH);
        for (const event of events) await ctx.db.delete(event._id);
        if (events.length === BATCH) return "more";
      }
      if ("htmlStorageId" in row && row.htmlStorageId && (await ctx.db.system.get(row.htmlStorageId))) {
        await ctx.storage.delete(row.htmlStorageId);
      }
      if ("sourceRepoFullName" in row && table === "repositories") {
        await rateLimiter.reset(ctx, "sandboxCostUsdPerRepositoryDaily", { key: repositoryCostKey(row._id) });
      }
      await ctx.db.delete(row._id);
    }
    return "more";
  }
  for (const bucket of userBuckets) await rateLimiter.reset(ctx, bucket, { key: token });
  return "empty";
}
