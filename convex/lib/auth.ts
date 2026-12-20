import { internal } from "../_generated/api";
import type { ActionCtx, MutationCtx, QueryCtx } from "../_generated/server";
import { assertDemoAccess, isRetentionEnabled } from "./demoPolicy";

type AuthContext = ActionCtx | MutationCtx | QueryCtx;

export async function requireSignedInIdentity(ctx: AuthContext, message = "You must sign in to use this app.") {
  const identity = await ctx.auth.getUserIdentity();
  if (!identity) throw new Error(message);
  return identity;
}

export async function requireViewerIdentity(ctx: AuthContext, message?: string) {
  const identity = await requireSignedInIdentity(ctx, message);
  if (!isRetentionEnabled()) return identity;
  if ("db" in ctx) await assertDemoAccess(ctx, identity.tokenIdentifier);
  else await ctx.runQuery(internal.demoRetention.checkAccess, { token: identity.tokenIdentifier });
  return identity;
}

export function getViewerLabel(identity: { name?: string | null; email?: string | null; tokenIdentifier: string }) {
  return identity.name ?? identity.email ?? identity.tokenIdentifier;
}
