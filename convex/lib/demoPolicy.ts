import { ConvexError } from "convex/values";
import type { QueryCtx, MutationCtx } from "../_generated/server";

export const DEMO_LIFETIME = 24 * 60 * 60_000;
const WORKOS_ISSUER = "https://api.workos.com/user_management/";

// Pin destructive work to this deployment's system URL. Copies of production
// data or credentials in dev/preview must never enable account expiration.
const PRODUCTION_URL = "https://wonderful-guanaco-897.convex.cloud";

export function isRetentionEnabled() {
  return process.env.CONVEX_CLOUD_URL === PRODUCTION_URL;
}

export function workosTokenPrefix() {
  const clientId = process.env.WORKOS_CLIENT_ID;
  if (!clientId || !/^client_[A-Za-z0-9]+$/.test(clientId)) throw new Error("Invalid WorkOS client ID");
  return `${WORKOS_ISSUER}${clientId}|`;
}

export function validUserId(id: string) {
  return /^user_[A-Za-z0-9]+$/.test(id);
}

// Check the issuer on every destructive step, including jobs queued before
// a deployment changed WorkOS environments.
export function workosUserId(token: string) {
  const prefix = workosTokenPrefix();
  const id = token.slice(prefix.length);
  if (!token.startsWith(prefix) || !validUserId(id)) {
    throw new Error("Refusing to process a foreign or malformed WorkOS identity.");
  }
  return id;
}

export function findDemo(ctx: QueryCtx | MutationCtx, token: string) {
  return ctx.db
    .query("demoAccounts")
    .withIndex("by_tokenIdentifier", (q) => q.eq("tokenIdentifier", token))
    .unique();
}

// Only WorkOS issues identities in auth.config.ts. An unverified WorkOS
// registration cannot use a stale JWT to recreate data after deletion.
export async function demoDeadline(ctx: QueryCtx | MutationCtx, token: string): Promise<number | null | undefined> {
  if (!isRetentionEnabled()) return undefined;
  workosUserId(token);
  const row = await findDemo(ctx, token);
  return row?.expiresAt ?? null;
}

export async function assertDemoAccess(ctx: QueryCtx | MutationCtx, token: string) {
  const deadline = await demoDeadline(ctx, token);
  if (deadline === null || (deadline !== undefined && deadline <= Date.now())) {
    throw new ConvexError("Demo access has expired or is awaiting verification.");
  }
}
