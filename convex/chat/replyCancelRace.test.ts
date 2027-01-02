/// <reference types="vite/client" />

/**
 * Stop racing the end of a reply, through the real action, reply session and
 * stream controller. Only the LLM gateway is faked.
 *
 * The controller polls for cancellation once a second, so Stop can land at
 * three different moments relative to the model. The text the user already saw
 * must survive all of them.
 */

import { getFunctionName, type FunctionReference } from "convex/server";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api, internal } from "../_generated/api";
import type { ActionCtx } from "../_generated/server";
import { createTestConvex, type SystifyTestConvex } from "../../test/convex/harness";
import { runAssistantReplySession } from "./replySession";

const mocks = vi.hoisted(() => ({ streamViaGateway: vi.fn() }));

vi.mock("../lib/llmGateway", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/llmGateway")>()),
  streamViaGateway: mocks.streamViaGateway,
}));

vi.mock("../lib/providerEnv", () => ({ hasProviderApiKey: () => true }));

const OWNER = "user|reply-cancel-race";
/** Long enough to cross the flush threshold, so it is persisted as a stream chunk. */
const FLUSHED_TEXT = `${"Flushed sentence. ".repeat(20)}`;
const BUFFERED_TEXT = "Buffered tail.";

async function seedReply(t: SystifyTestConvex) {
  return await t.run(async (ctx) => {
    const threadId = await ctx.db.insert("threads", {
      ownerTokenIdentifier: OWNER,
      title: "Race",
      mode: "discuss",
      lastMessageAt: Date.now(),
    });
    const jobId = await ctx.db.insert("jobs", {
      threadId,
      ownerTokenIdentifier: OWNER,
      kind: "chat",
      status: "queued",
      stage: "queued",
      progress: 0,
      costCategory: "chat",
      triggerSource: "user",
      leaseExpiresAt: Date.now() + 60_000,
    });
    const message = { threadId, jobId, ownerTokenIdentifier: OWNER, mode: "discuss" as const };
    const model = { provider: "openai" as const, modelName: "gpt-5.5" };
    const userMessageId = await ctx.db.insert("messages", {
      ...message,
      ...model,
      role: "user",
      status: "completed",
      content: "Hello",
    });
    const assistantMessageId = await ctx.db.insert("messages", {
      ...message,
      ...model,
      role: "assistant",
      status: "pending",
      content: "",
    });
    await ctx.db.insert("messageStreams", {
      threadId,
      jobId,
      assistantMessageId,
      ownerTokenIdentifier: OWNER,
      compactedContent: "",
      compactedThroughSequence: -1,
      nextSequence: 0,
      startedAt: Date.now(),
      lastAppendedAt: Date.now(),
    });
    return { threadId, jobId, userMessageId, assistantMessageId };
  });
}

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  mocks.streamViaGateway.mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
});

test.each([
  ["the model finishes before the next poll", "finish"],
  ["the model throws before the next poll", "throw"],
  ["the poll notices Stop while the model is still writing", "poll"],
] as const)("Stop keeps the visible text and records usage when %s", async (_name, ending) => {
  const t = createTestConvex();
  const ids = await seedReply(t);
  // Resolves only when the poll aborts the stream, so a broken poll hangs the
  // test instead of passing through the "model throws" path.
  let notifyAborted = () => {};
  const aborted = new Promise<void>((resolve) => {
    notifyAborted = resolve;
  });
  const abort = vi.fn(() => notifyAborted());

  mocks.streamViaGateway.mockImplementation(async () => {
    async function* fullStream() {
      yield { type: "text-delta", id: "1", text: FLUSHED_TEXT };
      yield { type: "text-delta", id: "1", text: BUFFERED_TEXT };
      await t
        .withIdentity({ tokenIdentifier: OWNER })
        .mutation(api.chat.cancel.cancelInFlightReply, { threadId: ids.threadId });
      if (ending === "throw") {
        throw new Error("Provider error");
      }
      if (ending === "poll") {
        await aborted;
      }
    }
    return {
      fullStream: fullStream(),
      finalUsage: Promise.resolve({ inputTokens: 5, outputTokens: 7 }),
      finalCostUsd: Promise.resolve(0.01),
      abort,
    };
  });

  await t.action(internal.chat.generation.generateAssistantReply, ids);

  if (ending === "poll") {
    expect(abort).toHaveBeenCalled();
  }
  const state = await t.run(async (ctx) => ({
    message: await ctx.db.get(ids.assistantMessageId),
    job: await ctx.db.get(ids.jobId),
    streams: await ctx.db.query("messageStreams").take(5),
    chunks: await ctx.db.query("messageStreamChunks").take(5),
    usage: await ctx.db.query("userUsageEvents").take(5),
  }));
  expect(state.message).toMatchObject({
    status: "cancelled",
    content: FLUSHED_TEXT + BUFFERED_TEXT,
    errorMessage: "Cancelled by user.",
    estimatedOutputTokens: 7,
    estimatedCostUsd: 0.01,
  });
  expect(state.job).toMatchObject({ status: "cancelled", errorMessage: "Cancelled by user." });
  expect(state.streams).toEqual([]);
  expect(state.chunks).toEqual([]);
  expect(state.usage).toHaveLength(1);
});

test.each([
  { name: "committed, stopped", stopped: true, committed: true },
  { name: "rolled back, stopped", stopped: true, committed: false },
  { name: "committed, not stopped", stopped: false, committed: true },
  { name: "rolled back, not stopped", stopped: false, committed: false },
  { name: "committed, Stop polled before the error", stopped: true, committed: true, polled: true },
  { name: "committed, first settlement rejected", stopped: false, committed: true, rejectSettlement: true },
])("a failed flush keeps its text exactly once ($name)", async ({ stopped, committed, polled, rejectSettlement }) => {
  // The action cannot tell whether a flush that errored was committed.
  const t = createTestConvex();
  const ids = await seedReply(t);
  await t.mutation(internal.chat.streaming.markAssistantReplyRunning, {
    assistantMessageId: ids.assistantMessageId,
    jobId: ids.jobId,
  });
  const secondChunk = "Second chunk. ".repeat(20);
  let appends = 0;
  let rejectedSettlements = 0;
  let notifyAborted = () => {};
  const aborted = new Promise<void>((resolve) => {
    notifyAborted = resolve;
  });
  const ctx = {
    runQuery: (ref: FunctionReference<"query">, args: Record<string, unknown>) => t.query(ref, args),
    runMutation: async (ref: FunctionReference<"mutation">, args: Record<string, unknown>) => {
      const name = getFunctionName(ref);
      if (rejectSettlement && name === "chat/streaming:failAssistantReply" && rejectedSettlements === 0) {
        rejectedSettlements += 1;
        throw new Error("Lost connection");
      }
      const isSecondAppend = name === "chat/streaming:appendAssistantStreamChunk" && (appends += 1) === 2;
      if (!isSecondAppend) {
        return await t.mutation(ref, args);
      }
      if (committed) {
        await t.mutation(ref, args);
      }
      if (stopped) {
        await t
          .withIdentity({ tokenIdentifier: OWNER })
          .mutation(api.chat.cancel.cancelInFlightReply, { threadId: ids.threadId });
      }
      if (polled) {
        await aborted;
      }
      throw new Error("Lost connection");
    },
  } as unknown as ActionCtx;
  mocks.streamViaGateway.mockImplementation(async () => {
    async function* fullStream() {
      yield { type: "text-delta", id: "1", text: FLUSHED_TEXT };
      yield { type: "text-delta", id: "1", text: secondChunk };
    }
    return {
      fullStream: fullStream(),
      finalUsage: Promise.resolve({ inputTokens: 5, outputTokens: 7 }),
      finalCostUsd: Promise.resolve(0.01),
      abort: () => notifyAborted(),
    };
  });

  await runAssistantReplySession(ctx, ids);

  const message = await t.run(async (ctx) => await ctx.db.get(ids.assistantMessageId));
  expect(appends).toBe(2);
  expect(rejectedSettlements).toBe(rejectSettlement ? 1 : 0);
  expect(message?.status).toBe(stopped ? "cancelled" : "failed");
  expect(message?.content).toBe(FLUSHED_TEXT + secondChunk);
});

test.each([{ stopped: true }, { stopped: false }])(
  "the first text survives a failed first-content timestamp (stopped: $stopped)",
  async ({ stopped }) => {
    const t = createTestConvex();
    const ids = await seedReply(t);
    await t.mutation(internal.chat.streaming.markAssistantReplyRunning, {
      assistantMessageId: ids.assistantMessageId,
      jobId: ids.jobId,
    });
    const settlements: Record<string, unknown>[] = [];
    const ctx = {
      runQuery: (ref: FunctionReference<"query">, args: Record<string, unknown>) => t.query(ref, args),
      runMutation: async (ref: FunctionReference<"mutation">, args: Record<string, unknown>) => {
        const name = getFunctionName(ref);
        if (name === "chat/streaming:failAssistantReply" || name === "chat/streaming:markAssistantReplyCancelled") {
          settlements.push(args);
        }
        const result = await t.mutation(ref, args);
        if (name === "chat/streaming:markAssistantFirstContentAt") {
          if (stopped) {
            await t
              .withIdentity({ tokenIdentifier: OWNER })
              .mutation(api.chat.cancel.cancelInFlightReply, { threadId: ids.threadId });
          }
          throw new Error("Lost connection");
        }
        return result;
      },
    } as unknown as ActionCtx;
    mocks.streamViaGateway.mockImplementation(async () => {
      async function* fullStream() {
        yield { type: "text-delta", id: "1", text: BUFFERED_TEXT };
      }
      return {
        fullStream: fullStream(),
        finalUsage: Promise.resolve({ inputTokens: 5, outputTokens: 7 }),
        finalCostUsd: Promise.resolve(0.01),
        abort: () => {},
      };
    });

    await runAssistantReplySession(ctx, ids);

    const message = await t.run(async (ctx) => await ctx.db.get(ids.assistantMessageId));
    expect(message).toMatchObject({ status: stopped ? "cancelled" : "failed", content: BUFFERED_TEXT });
    // Sent only after an unconfirmed flush, so a rolled-back backend that does
    // not know the argument still accepts every ordinary settlement.
    expect(settlements).toHaveLength(1);
    expect(settlements[0].flushedLength).toBeUndefined();
  },
);
