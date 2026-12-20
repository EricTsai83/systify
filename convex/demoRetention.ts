import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import { internalAction, internalMutation, internalQuery, type MutationCtx } from "./_generated/server";
import { drainDemoBatch } from "./lib/demoDeletion";
import {
  assertDemoAccess,
  DEMO_LIFETIME,
  findDemo,
  isRetentionEnabled,
  validUserId,
  workosTokenPrefix,
  workosUserId,
} from "./lib/demoPolicy";

const RETRY_DELAY = 10 * 60_000;
const accountArgs = { id: v.id("demoAccounts") };
type WorkOSUser = { id: string; created_at: string };

async function workos(path: string, method = "GET") {
  const key = process.env.WORKOS_API_KEY;
  if (!isRetentionEnabled() || !key || key.startsWith("sk_test_")) {
    throw new Error("Account cleanup requires production Convex and WorkOS credentials.");
  }
  const res = await fetch("https://api.workos.com/user_management/users" + path, {
    method,
    headers: { Authorization: `Bearer ${key}` },
    redirect: "error",
  });
  if (!res.ok && res.status !== 404) throw new Error(`WorkOS retention request failed (${res.status})`);
  return res;
}

async function getUser(id: string): Promise<WorkOSUser | null> {
  const response = await workos("/" + id);
  if (response.status === 404) return null;
  const user: WorkOSUser = await response.json();
  if (user.id !== id) throw new Error("WorkOS user mismatch");
  return user;
}

function deadline(user: WorkOSUser) {
  const created = Date.parse(user.created_at);
  if (!validUserId(user.id) || !Number.isFinite(created) || created <= 0 || created > Date.now() + 60_000) {
    throw new Error("Invalid WorkOS registration");
  }
  return created + DEMO_LIFETIME;
}

export const checkAccess = internalQuery({
  args: { token: v.string() },
  handler: async (ctx, { token }) => {
    await assertDemoAccess(ctx, token);
  },
});

// First visit. Deduplicate concurrent requests and never trust a registration
// time or user ID supplied by the browser.
export async function requestVerification(ctx: MutationCtx, token: string) {
  if (!isRetentionEnabled()) return;
  workosUserId(token);
  if (await findDemo(ctx, token)) return;
  const id = await ctx.db.insert("demoAccounts", {
    tokenIdentifier: token,
    retryAt: Date.now() + RETRY_DELAY,
  });
  await ctx.scheduler.runAfter(0, internal.demoRetention.processAccount, { id });
}

export const register = internalMutation({
  args: { users: v.array(v.object({ token: v.string(), expiresAt: v.number() })) },
  handler: async (ctx, { users }) => {
    if (!isRetentionEnabled()) return;
    for (const { token, expiresAt } of users) {
      workosUserId(token);
      const existing = await findDemo(ctx, token);
      if (existing?.expiresAt !== undefined) continue;
      const fields = { expiresAt, retryAt: Math.max(Date.now(), expiresAt) + RETRY_DELAY };
      const id = existing?._id ?? (await ctx.db.insert("demoAccounts", { tokenIdentifier: token, ...fields }));
      if (existing) await ctx.db.patch(id, fields);
      await ctx.scheduler.runAt(Math.max(Date.now(), expiresAt), internal.demoRetention.processAccount, { id });
    }
  },
});

// WorkOS is dedicated to this app. Include accounts created without a
// successful callback, and registrations predating this deployment.
export const reconcile = internalAction({
  args: { after: v.optional(v.string()) },
  handler: async (ctx, { after }): Promise<void> => {
    if (!isRetentionEnabled()) return;
    const prefix = workosTokenPrefix();
    if (!after) await ctx.runMutation(internal.demoRetention.retryDue, {});
    const response = await workos("?limit=100" + (after ? "&after=" + encodeURIComponent(after) : ""));
    if (!response.ok) throw new Error("WorkOS directory unavailable");
    const page: { data: WorkOSUser[]; list_metadata: { after: string | null } } = await response.json();
    const users = page.data.map((user) => ({
      token: prefix + user.id,
      expiresAt: deadline(user),
    }));
    if (users.length) await ctx.runMutation(internal.demoRetention.register, { users });
    const next = page.list_metadata.after;
    if (next && next !== after) await ctx.scheduler.runAfter(0, internal.demoRetention.reconcile, { after: next });
  },
});

export const retryDue = internalMutation({
  args: {},
  handler: async (ctx) => {
    if (!isRetentionEnabled()) return;
    const now = Date.now();
    const due = await ctx.db
      .query("demoAccounts")
      .withIndex("by_retryAt", (q) => q.lte("retryAt", now))
      .take(50);
    for (const row of due) {
      await ctx.db.patch(row._id, { retryAt: now + RETRY_DELAY });
      await ctx.scheduler.runAfter(0, internal.demoRetention.processAccount, { id: row._id });
    }
    if (due.length === 50) await ctx.scheduler.runAfter(0, internal.demoRetention.retryDue, {});
  },
});

export const lookup = internalQuery({
  args: accountArgs,
  handler: async (ctx, { id }) => await ctx.db.get(id),
});

export const drain = internalMutation({
  args: { ...accountArgs, finish: v.boolean() },
  handler: async (ctx, { id, finish }): Promise<"more" | "waiting" | "empty" | "skip"> => {
    if (!isRetentionEnabled()) return "skip";
    const row = await ctx.db.get(id);
    if (!row || row.expiresAt === undefined || row.expiresAt > Date.now()) return "skip";
    workosUserId(row.tokenIdentifier);
    const result = await drainDemoBatch(ctx, row.tokenIdentifier);
    if (finish && result === "empty") await ctx.db.delete(id);
    return result;
  },
});

export const forgetPending = internalMutation({
  args: accountArgs,
  handler: async (ctx, { id }) => {
    if (!isRetentionEnabled()) return;
    const row = await ctx.db.get(id);
    if (row && row.expiresAt === undefined) {
      workosUserId(row.tokenIdentifier);
      await ctx.db.delete(id);
    }
  },
});

// A failed external call leaves the retry row intact. If DELETE succeeded
// but its response was lost, a subsequent 404 completes the same operation.
export const processAccount = internalAction({
  args: accountArgs,
  handler: async (ctx, { id }): Promise<void> => {
    if (!isRetentionEnabled()) return;
    const row: Doc<"demoAccounts"> | null = await ctx.runQuery(internal.demoRetention.lookup, { id });
    if (!row) return;
    const userId = workosUserId(row.tokenIdentifier);
    if (row.expiresAt !== undefined && row.expiresAt > Date.now()) return;
    const user = await getUser(userId);
    if (row.expiresAt === undefined) {
      if (!user) await ctx.runMutation(internal.demoRetention.forgetPending, { id });
      else
        await ctx.runMutation(internal.demoRetention.register, {
          users: [{ token: row.tokenIdentifier, expiresAt: deadline(user) }],
        });
      return;
    }
    if (user && deadline(user) !== row.expiresAt) throw new Error("Registration time changed");
    for (let pass = 0; pass < 24; pass++) {
      const result = await ctx.runMutation(internal.demoRetention.drain, { id, finish: false });
      if (result === "skip") return;
      if (result === "waiting") {
        await ctx.scheduler.runAfter(60_000, internal.demoRetention.processAccount, { id });
        return;
      }
      if (result === "empty") {
        if (user) await workos("/" + userId, "DELETE");
        await ctx.runMutation(internal.demoRetention.drain, { id, finish: true });
        return;
      }
    }
    await ctx.scheduler.runAfter(0, internal.demoRetention.processAccount, { id });
  },
});
