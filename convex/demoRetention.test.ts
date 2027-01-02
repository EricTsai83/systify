/// <reference types="vite/client" />
import { register as registerRateLimiter } from "@convex-dev/rate-limiter/test";
import { convexTest } from "convex-test";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api, internal } from "./_generated/api";
import { DEMO_LIFETIME, findDemo } from "./lib/demoPolicy";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");
const prefix = "https://api.workos.com/user_management/client_demo|";
const owner = prefix + "user_owner";
const guest = prefix + "user_guest";
const now = Date.parse("2026-01-10T12:00:00Z");
const makeUser = (id: string, createdAt = now - DEMO_LIFETIME) => ({
  id,
  created_at: new Date(createdAt).toISOString(),
});
const visitor = makeUser("user_guest");
function setup(user = visitor, deleteStatus = 204) {
  const t = convexTest(schema, modules);
  registerRateLimiter(t);
  const deleted: string[] = [];
  const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
    const id = new URL(url).pathname.split("/").at(-1);
    if (init.method === "DELETE") {
      deleted.push(id!);
      return new Response(null, { status: deleteStatus });
    }
    if (id === "users") return Response.json({ data: [user], list_metadata: { after: null } });
    if (id === user.id) return Response.json(user);
    return new Response(null, { status: 404 });
  });
  vi.stubGlobal("fetch", fetchMock);
  return { t, deleted, fetchMock };
}
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(now);
  vi.stubEnv("CONVEX_CLOUD_URL", "https://wonderful-guanaco-897.convex.cloud");
  vi.stubEnv("WORKOS_CLIENT_ID", "client_demo");
  vi.stubEnv("WORKOS_API_KEY", "test-only");
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

test.each(["https://dev.convex.cloud", "https://preview.convex.cloud", "http://localhost:3210", undefined])(
  "non-production deployment %s preserves accounts even with overdue jobs",
  async (url) => {
    const { t, fetchMock } = setup();
    // Simulate a previously scheduled job and expired rows copied from production.
    await t.mutation(internal.demoRetention.register, { users: [{ token: guest, expiresAt: now + 1000 }] });
    vi.stubEnv("CONVEX_CLOUD_URL", url);
    const client = t.withIdentity({ tokenIdentifier: guest });
    await client.mutation(api.viewerAccess.ensureSelf, {});
    await client.mutation(api.chat.threads.createThread, {});
    const [thread] = await client.query(api.chat.threads.listRepolessThreads, {});
    const link = await client.mutation(api.chat.threadShares.createOrGetThreadShare, { threadId: thread._id });
    expect(link.expiresAt).toBeGreaterThan(now + 1000);
    await vi.advanceTimersByTimeAsync(DEMO_LIFETIME + 1);
    await t.finishInProgressScheduledFunctions();
    await t.action(internal.demoRetention.reconcile, {});
    await t.mutation(internal.demoRetention.retryDue, {});
    await t.mutation(internal.demoRetention.register, { users: [{ token: owner, expiresAt: now }] });
    await t.withIdentity({ tokenIdentifier: owner }).mutation(api.viewerAccess.ensureSelf, {});
    const row = await t.run((ctx) => findDemo(ctx, guest));
    expect(await t.mutation(internal.demoRetention.drain, { id: row!._id, finish: true })).toBe("skip");
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await t.run((ctx) => findDemo(ctx, owner))).toBeNull();
    expect((await client.query(api.viewerAccess.getSelf, {})).demoExpiresAt).toBeUndefined();
    expect((await client.query(api.chat.threads.listRepolessThreads, {}))[0]._id).toBe(thread._id);
    expect(await t.run((ctx) => ctx.db.query("userAccessProfiles").take(3))).toHaveLength(2);
    expect(fetchMock).not.toHaveBeenCalled();
  },
);

test("production refuses a development WorkOS key before cleanup", async () => {
  const { t, fetchMock } = setup();
  vi.stubEnv("WORKOS_API_KEY", "sk_test_example");
  const id = await t.run(async (ctx) => {
    await ctx.db.insert("userPreferences", { ownerTokenIdentifier: guest });
    return ctx.db.insert("demoAccounts", { tokenIdentifier: guest, expiresAt: now, retryAt: now });
  });
  await expect(t.action(internal.demoRetention.processAccount, { id })).rejects.toThrow(/production/);
  expect(await t.run((ctx) => ctx.db.query("userPreferences").first())).not.toBeNull();
  expect(fetchMock).not.toHaveBeenCalled();
});

test("registration time is authoritative and an active session cannot extend the deadline", async () => {
  const { t, deleted } = setup(makeUser("user_guest", now - 12345));
  const client = t.withIdentity({ tokenIdentifier: guest });
  const expected = now - 12345 + DEMO_LIFETIME;
  await expect(client.mutation(api.chat.threads.createThread, {})).rejects.toThrow(/verification/);
  await client.mutation(api.viewerAccess.ensureSelf, {});
  await vi.advanceTimersByTimeAsync(0);
  await t.finishInProgressScheduledFunctions();
  expect((await client.query(api.viewerAccess.getSelf, {})).demoExpiresAt).toBe(expected);
  vi.setSystemTime(expected - 1);
  await client.mutation(api.viewerAccess.ensureSelf, {});
  await client.mutation(api.chat.threads.createThread, {});
  const [thread] = await client.query(api.chat.threads.listRepolessThreads, {});
  const link = await client.mutation(api.chat.threadShares.createOrGetThreadShare, { threadId: thread._id });
  expect(link.expiresAt).toBe(expected);
  expect((await client.query(api.viewerAccess.getSelf, {})).demoExpiresAt).toBe(expected);
  expect(deleted).toHaveLength(0);
  vi.setSystemTime(expected);
  await expect(client.mutation(api.chat.threads.createThread, {})).rejects.toThrow(/expired/);
  expect((await client.query(api.viewerAccess.getSelf, {})).demoExpired).toBe(true);
  expect(await t.query(api.chat.threadShares.getPublicThreadShare, { token: link.token })).toBeNull();
});

test("scheduled sweep discovers WorkOS signups, removes only guest data and all storage and nested rows", async () => {
  const { t, deleted } = setup();

  const storageId = await t.run(async (ctx) => {
    for (const token of [owner, guest, prefix + "user_other"]) {
      await ctx.db.insert("userPreferences", { ownerTokenIdentifier: token, traits: ["keep isolated"] });
    }
    const fields = { ownerTokenIdentifier: guest };
    const repositoryId = await ctx.db.insert("repositories", {
      ...fields,
      sourceHost: "github",
      sourceUrl: "https://github.com/example/repo",
      sourceRepoFullName: "example/repo",
      sourceRepoOwner: "example",
      sourceRepoName: "repo",
      visibility: "public",
      accessMode: "private",
      importStatus: "completed",
      detectedLanguages: [],
      packageManagers: [],
      entrypoints: [],
      fileCount: 0,
      color: "blue",
      lastAccessedAt: now,
    });
    const threadId = await ctx.db.insert("threads", {
      ...fields,
      title: "No repo",
      mode: "discuss",
      lastMessageAt: now,
    });
    const messageId = await ctx.db.insert("messages", {
      ...fields,
      threadId,
      role: "user",
      status: "completed",
      mode: "discuss",
      content: "demo",
    });
    for (let sequence = 0; sequence < 15; sequence++)
      await ctx.db.insert("messageToolCallEvents", {
        messageId,
        toolCallId: "id",
        sequence,
        type: "start",
        toolName: "search",
        inputSummary: "test",
        occurredAt: now,
      });
    const content = { ...fields, repositoryId, title: "doc", description: "demo", contentMarkdown: "test", version: 1 };
    const artifactId = await ctx.db.insert("artifacts", { ...content, kind: "readme_summary" });
    const htmlStorageId = await ctx.storage.store(new Blob(["demo"]));
    await ctx.db.insert("artifactVersions", {
      ...content,
      artifactId,
      htmlStorageId,
      renderFormat: "html",
      createdAt: now,
    });
    return htmlStorageId;
  });
  await t.action(internal.demoRetention.reconcile, {});
  await t.finishAllScheduledFunctions(vi.runAllTimers);
  expect(deleted).toEqual(["user_guest"]);
  await t.run(async (ctx) => {
    expect(await ctx.storage.get(storageId)).toBeNull();
    expect((await ctx.db.query("userPreferences").take(3)).map((r) => r.ownerTokenIdentifier)).toEqual([
      owner,
      prefix + "user_other",
    ]);

    for (const table of [
      "demoAccounts",
      "threads",
      "messages",
      "messageToolCallEvents",
      "repositories",
      "artifacts",
      "artifactVersions",
    ] as const) {
      expect(await ctx.db.query(table).first()).toBeNull();
    }
  });
  await expect(t.withIdentity({ tokenIdentifier: guest }).mutation(api.chat.threads.createThread, {})).rejects.toThrow(
    /verification/,
  );
});

test.each(["free", "internal"] as const)("the original %s account expires even while active", async (plan) => {
  const { t, deleted } = setup(makeUser("user_owner", now - DEMO_LIFETIME + 1000));
  const client = t.withIdentity({ tokenIdentifier: owner });
  await t.run(async (ctx) => {
    await ctx.db.insert("userAccessProfiles", {
      ownerTokenIdentifier: owner,
      plan,
      billingStatus: "none",
      createdAt: now,
      updatedAt: now,
    });
    await ctx.db.insert("userPreferences", { ownerTokenIdentifier: owner });
  });
  await t.action(internal.demoRetention.reconcile, {});
  await vi.advanceTimersByTimeAsync(999);
  expect((await client.mutation(api.viewerAccess.ensureSelf, {})).plan).toBe(plan);
  expect((await client.query(api.viewerAccess.getSelf, {})).demoExpiresAt).toBe(now + 1000);
  expect(deleted).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  await t.finishInProgressScheduledFunctions();
  expect(deleted).toEqual(["user_owner"]);
  await t.run(async (ctx) => {
    expect(await ctx.db.query("userAccessProfiles").first()).toBeNull();
    expect(await ctx.db.query("userPreferences").first()).toBeNull();
    expect(await findDemo(ctx, owner)).toBeNull();
  });
});

test("no WorkOS request or local cleanup for a missing client or stale issuer", async () => {
  const { t, fetchMock } = setup();
  vi.stubEnv("WORKOS_CLIENT_ID", undefined);
  await expect(t.action(internal.demoRetention.reconcile, {})).rejects.toThrow(/client ID/);
  vi.stubEnv("WORKOS_CLIENT_ID", "client_other");
  const id = await t.run(async (ctx) => {
    await ctx.db.insert("userPreferences", { ownerTokenIdentifier: guest });
    return ctx.db.insert("demoAccounts", { tokenIdentifier: guest, expiresAt: now, retryAt: now });
  });
  await expect(t.action(internal.demoRetention.processAccount, { id })).rejects.toThrow(/foreign/);
  await expect(t.mutation(internal.demoRetention.drain, { id, finish: false })).rejects.toThrow(/foreign/);
  expect(await t.run((ctx) => ctx.db.query("userPreferences").first())).not.toBeNull();
  expect(fetchMock).not.toHaveBeenCalled();
});

test("failed WorkOS deletion is retried and a lost DELETE response is safe", async () => {
  const { t, deleted, fetchMock } = setup(visitor, 503);
  const id = await t.run((ctx) =>
    ctx.db.insert("demoAccounts", { tokenIdentifier: guest, expiresAt: now, retryAt: now }),
  );
  await expect(t.action(internal.demoRetention.processAccount, { id })).rejects.toThrow(/503/);
  expect(await t.run((ctx) => ctx.db.get(id))).not.toBeNull();
  fetchMock.mockResolvedValueOnce(new Response(null, { status: 404 }));
  await t.mutation(internal.demoRetention.retryDue, {});
  await t.finishAllScheduledFunctions(vi.runAllTimers);
  expect(deleted).toEqual(["user_guest"]);
  expect(await t.run((ctx) => ctx.db.get(id))).toBeNull();
});

test("runs at the precise registration deadline even without another login", async () => {
  const { t, deleted } = setup(makeUser("user_guest", now - DEMO_LIFETIME + 60000));
  await t.action(internal.demoRetention.reconcile, {});
  await t.action(internal.demoRetention.reconcile, {});
  await vi.advanceTimersByTimeAsync(59999);
  expect(deleted).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  await t.finishInProgressScheduledFunctions();
  expect(deleted).toEqual(["user_guest"]);
  expect(await t.run((ctx) => findDemo(ctx, guest))).toBeNull();
});

test("a conflicting WorkOS timestamp blocks deletion", async () => {
  const { t, deleted } = setup(makeUser("user_guest", now));
  const id = await t.run(async (ctx) => {
    await ctx.db.insert("userPreferences", { ownerTokenIdentifier: guest });
    return await ctx.db.insert("demoAccounts", {
      tokenIdentifier: guest,
      expiresAt: now,
      retryAt: now,
    });
  });
  await expect(t.action(internal.demoRetention.processAccount, { id })).rejects.toThrow(/Registration time/);
  expect(await t.run((ctx) => ctx.db.query("userPreferences").first())).not.toBeNull();
  expect(deleted).toEqual([]);
});

test.each([
  { account: "erased", events: 0 },
  { account: "still registered", events: 1 },
])("a deleted reply that settles late records usage only for an account that exists ($account)", async (scenario) => {
  const { t } = setup();
  const ids = await t.run(async (ctx) => {
    if (scenario.account !== "erased") {
      await ctx.db.insert("demoAccounts", { tokenIdentifier: guest, expiresAt: now + 1, retryAt: now + 1 });
    }
    const threadId = await ctx.db.insert("threads", {
      ownerTokenIdentifier: guest,
      title: "Erased",
      mode: "discuss",
      lastMessageAt: now,
    });
    const jobId = await ctx.db.insert("jobs", {
      threadId,
      ownerTokenIdentifier: guest,
      kind: "chat",
      status: "running",
      stage: "running",
      progress: 0,
      costCategory: "chat",
      triggerSource: "user",
    });
    const assistantMessageId = await ctx.db.insert("messages", {
      threadId,
      jobId,
      ownerTokenIdentifier: guest,
      role: "assistant",
      status: "streaming",
      mode: "discuss",
      content: "",
    });
    for (const id of [assistantMessageId, jobId, threadId]) {
      await ctx.db.delete(id);
    }
    return { jobId, assistantMessageId };
  });
  await t.mutation(internal.chat.streaming.settleOrphanedReplyUsage, {
    ...ids,
    payer: { ownerTokenIdentifier: guest, groundSandbox: false, repositoryId: null },
    inputTokens: 10,
    outputTokens: 10,
    costUsd: 0.01,
  });
  expect(await t.run(async (ctx) => await ctx.db.query("userUsageEvents").take(5))).toHaveLength(scenario.events);
});
