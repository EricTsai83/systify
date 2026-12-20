import { v } from "convex/values";
import { internalQuery, mutation, query } from "./_generated/server";
import { requireSignedInIdentity } from "./lib/auth";
import { demoDeadline } from "./lib/demoPolicy";
import { requestVerification } from "./demoRetention";
import { ensureViewerAccessProfile, getViewerAccess, getViewerAccessByOwnerTokenIdentifier } from "./lib/entitlements";

export const getSelf = query({
  args: {},
  handler: async (ctx) => {
    const identity = await requireSignedInIdentity(ctx);
    const access = await getViewerAccess(ctx, identity);
    const demoExpiresAt = await demoDeadline(ctx, identity.tokenIdentifier);
    return demoExpiresAt === undefined
      ? access
      : { ...access, demoExpiresAt, demoExpired: demoExpiresAt !== null && demoExpiresAt <= Date.now() };
  },
});

export const ensureSelf = mutation({
  args: {},
  handler: async (ctx) => {
    const identity = await requireSignedInIdentity(ctx);
    const expires = await demoDeadline(ctx, identity.tokenIdentifier);
    if (expires === null) {
      await requestVerification(ctx, identity.tokenIdentifier);
      return await getViewerAccess(ctx, identity);
    }
    if (expires !== undefined && expires <= Date.now()) throw new Error("Demo expired.");
    return await ensureViewerAccessProfile(ctx, identity);
  },
});

export const getByOwnerTokenIdentifier = internalQuery({
  args: {
    ownerTokenIdentifier: v.string(),
    email: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    return await getViewerAccessByOwnerTokenIdentifier(ctx, {
      ownerTokenIdentifier: args.ownerTokenIdentifier,
      email: args.email ?? null,
    });
  },
});
