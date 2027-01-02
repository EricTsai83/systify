/// <reference types="vite/client" />

/**
 * What a stopped reply costs, through the real gateway and the real AI SDK.
 * Only the provider model is faked, because the behavior under test is what the
 * SDK reports after an abort: nothing for the step that was cut off.
 */

import { tool, type ToolSet } from "ai";
import { MockLanguageModelV3, simulateReadableStream } from "ai/test";
import { getFunctionName, type FunctionReference } from "convex/server";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { z } from "zod";
import { api, internal } from "../_generated/api";
import type { ActionCtx } from "../_generated/server";
import { estimateCostUsd } from "../lib/llmPricing";
import { assertSandboxDailyCostBudget, consumeSandboxDailyCost } from "../lib/rateLimit";
import { insertTestRepository } from "../../test/convex/fixtures";
import { createRateLimitedTestConvex, type SystifyTestConvex } from "../../test/convex/harness";
import { createReplyStreamController } from "./replyStreamController";

type DoStream = MockLanguageModelV3["doStream"];
type StreamPart =
  Awaited<ReturnType<DoStream>>["stream"] extends ReadableStream<infer Part> ? Exclude<Part, undefined> : never;

const mocks = vi.hoisted(() => ({ model: undefined as unknown }));

vi.mock("@ai-sdk/openai", () => ({ openai: () => mocks.model }));
vi.mock("../lib/providerEnv", () => ({ hasProviderApiKey: () => true }));

const OWNER = "user|reply-stop-usage";
const TEXT = "停止前寫好的 reply. ".repeat(30);
const utf8Tokens = (text: string) => Math.ceil(new TextEncoder().encode(text).length / 4);

async function seedReply(t: SystifyTestConvex) {
  await t.withIdentity({ tokenIdentifier: OWNER }).mutation(api.lib.userCost.updateViewerUsageProfile, {
    cycleAnchorDay: 1,
    timeZone: "UTC",
    budgetUsd: 1,
    hardCapEnabled: true,
  });
  const ids = await t.run(async (ctx) => {
    const threadId = await ctx.db.insert("threads", {
      ownerTokenIdentifier: OWNER,
      title: "Stop",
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
    const message = {
      threadId,
      jobId,
      ownerTokenIdentifier: OWNER,
      mode: "discuss" as const,
      provider: "openai" as const,
      modelName: "gpt-5.5",
    };
    const userMessageId = await ctx.db.insert("messages", {
      ...message,
      role: "user",
      status: "completed",
      content: "Hello",
    });
    const assistantMessageId = await ctx.db.insert("messages", {
      ...message,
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
  await t.mutation(internal.lib.usageAccountingMutations.reserveUsageLifecycle, {
    sourceId: `message:${ids.assistantMessageId}`,
    ownerTokenIdentifier: OWNER,
    repositoryId: null,
    feature: "chatReply",
    sandboxDailyCap: "none",
    occurredAtMs: Date.now(),
  });
  return ids;
}

const stop = (t: SystifyTestConvex, threadId: Awaited<ReturnType<typeof seedReply>>["threadId"]) =>
  t.withIdentity({ tokenIdentifier: OWNER }).mutation(api.chat.cancel.cancelInFlightReply, { threadId });

/** Sends `parts`, calls `onSent`, then hangs until the request is aborted, like `fetch`. */
function hangingStream(parts: StreamPart[], signal: AbortSignal | undefined, onSent: () => Promise<unknown>) {
  return new ReadableStream<StreamPart>({
    async start(controller) {
      signal?.addEventListener("abort", () => controller.error(signal.reason));
      parts.forEach((part) => controller.enqueue(part));
      await onSent();
    },
  });
}

const textParts = (text: string): StreamPart[] => [
  { type: "stream-start", warnings: [] },
  { type: "response-metadata", id: "response" },
  { type: "text-start", id: "1" },
  { type: "text-delta", id: "1", delta: text },
];

async function readSettlement(t: SystifyTestConvex, ids: Awaited<ReturnType<typeof seedReply>>) {
  return await t.run(async (ctx) => ({
    message: await ctx.db.get(ids.assistantMessageId),
    events: await ctx.db.query("userUsageEvents").take(5),
    reservation: await ctx.db.query("userUsageBudgetReservations").unique(),
    budget: await ctx.db.query("userUsageBudgetPeriods").unique(),
  }));
}

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  delete process.env.SANDBOX_DAILY_CAP_PER_USER_USD;
  vi.restoreAllMocks();
});

test("a reply stopped mid-answer is charged once, from its prompt and received text", async () => {
  const t = createRateLimitedTestConvex();
  const ids = await seedReply(t);
  let promptTokens = 0;
  mocks.model = new MockLanguageModelV3({
    doStream: async ({ prompt, abortSignal }) => {
      const [system, user] = prompt;
      if (system.role !== "system" || user.role !== "user" || user.content[0].type !== "text") {
        throw new Error("Unexpected prompt shape");
      }
      promptTokens = utf8Tokens(system.content + user.content[0].text);
      return { stream: hangingStream(textParts(TEXT), abortSignal, () => stop(t, ids.threadId)) };
    },
  });

  await t.action(internal.chat.generation.generateAssistantReply, ids);

  const outputTokens = utf8Tokens(TEXT);
  const costUsd = estimateCostUsd("openai", "gpt-5.5", { inputTokens: promptTokens, outputTokens })!;
  const state = await readSettlement(t, ids);
  expect(promptTokens).toBeGreaterThan(0);
  expect(state.message).toMatchObject({
    status: "cancelled",
    content: TEXT,
    estimatedInputTokens: promptTokens,
    estimatedOutputTokens: outputTokens,
    estimatedCostUsd: costUsd,
  });
  expect(state.message?.estimatedReasoningTokens).toBeUndefined();
  expect(state.events).toHaveLength(1);
  expect(state.events[0].costUsd).toBeCloseTo(costUsd, 10);
  expect(state.reservation).toMatchObject({ status: "settled", actualCostUsd: costUsd });
  expect(state.budget?.spentUsd).toBeCloseTo(costUsd, 10);
  expect(state.budget?.reservedUsd).toBe(0);
});

test("a reply stopped before the model answers costs nothing", async () => {
  const t = createRateLimitedTestConvex();
  const ids = await seedReply(t);
  mocks.model = new MockLanguageModelV3({
    doStream: async ({ abortSignal }) => {
      await stop(t, ids.threadId);
      return await new Promise((_resolve, reject) => {
        abortSignal?.addEventListener("abort", () => reject(abortSignal.reason as Error));
      });
    },
  });

  await t.action(internal.chat.generation.generateAssistantReply, ids);

  const state = await readSettlement(t, ids);
  expect(state.message?.status).toBe("cancelled");
  expect(state.message?.estimatedCostUsd).toBeUndefined();
  expect(state.events).toEqual([]);
  expect(state.reservation?.status).toBe("released");
  expect(state.budget).toMatchObject({ spentUsd: 0, reservedUsd: 0 });
});

test.each([
  { name: "an untouched bucket", alreadySpentCents: 0 },
  { name: "a partly spent bucket", alreadySpentCents: 5 },
  { name: "a fully overdrawn bucket", alreadySpentCents: 20 },
])("a stopped reply that cost more than the daily sandbox cap can absorb keeps its text ($name)", async (scenario) => {
  process.env.SANDBOX_DAILY_CAP_PER_USER_USD = "0.10";
  const t = createRateLimitedTestConvex();
  const ids = await seedReply(t);
  const charge = { ownerTokenIdentifier: OWNER, repositoryId: null };
  await t.run(async (ctx) => await consumeSandboxDailyCost(ctx, { ...charge, cents: scenario.alreadySpentCents }));
  await t.mutation(internal.chat.streaming.markAssistantReplyRunning, {
    assistantMessageId: ids.assistantMessageId,
    jobId: ids.jobId,
  });
  await t.run(async (ctx) => await ctx.db.patch(ids.assistantMessageId, { groundSandbox: true }));
  await stop(t, ids.threadId);

  await t.mutation(internal.chat.streaming.markAssistantReplyCancelled, {
    assistantMessageId: ids.assistantMessageId,
    jobId: ids.jobId,
    finalDelta: TEXT,
    inputTokens: 1,
    outputTokens: 7_000,
    costUsd: 0.21,
  });

  const state = await readSettlement(t, ids);
  expect(state.message).toMatchObject({ status: "cancelled", content: TEXT, estimatedCostUsd: 0.21 });
  expect(state.events).toHaveLength(1);
  await expect(
    t.run(async (ctx) => await assertSandboxDailyCostBudget(ctx, { ...charge, estimateCents: 1 })),
  ).rejects.toThrow();
});

test.each([
  { name: "while the next step is writing", stopDuring: "nextStep", requests: 2 },
  { name: "while a tool result is being saved", stopDuring: "toolWrite", requests: 2 },
  { name: "while a tool is running, before the next request", stopDuring: "tool", requests: 1 },
  { name: "after a failed check between steps", stopDuring: "nextStep", requests: 2, checkFails: true },
])("finished tool steps keep their reported usage when stopped $name", async ({ stopDuring, requests, checkFails }) => {
  const t = createRateLimitedTestConvex();
  const ids = await seedReply(t);
  await t.mutation(internal.chat.streaming.markAssistantReplyRunning, {
    assistantMessageId: ids.assistantMessageId,
    jobId: ids.jobId,
  });
  let calls = 0;
  let notifySecondCall = () => {};
  const secondCallSent = new Promise<void>((resolve) => {
    notifySecondCall = resolve;
  });
  let notifyAborted = () => {};
  const secondCallAborted = new Promise<void>((resolve) => {
    notifyAborted = resolve;
  });
  mocks.model = new MockLanguageModelV3({
    doStream: async ({ abortSignal }) => {
      // Like `fetch`, an already aborted signal rejects before anything is sent.
      abortSignal?.throwIfAborted();
      calls += 1;
      if (calls === 2) {
        notifySecondCall();
        abortSignal?.addEventListener("abort", notifyAborted);
        const onSent = async () => (stopDuring === "nextStep" ? await stop(t, ids.threadId) : undefined);
        return { stream: hangingStream(textParts(TEXT), abortSignal, onSent) };
      }
      const chunks: StreamPart[] = [
        ...textParts("Reading the file. "),
        { type: "text-end", id: "1" },
        { type: "tool-call", toolCallId: "call", toolName: "read", input: "{}" },
        {
          type: "finish",
          finishReason: { unified: "tool-calls", raw: undefined },
          usage: {
            inputTokens: { total: 1_000, noCache: 400, cacheRead: 600, cacheWrite: undefined },
            outputTokens: { total: 90, text: 20, reasoning: 70 },
          },
        },
      ];
      return { stream: simulateReadableStream({ chunks }) };
    },
  });
  const tools: ToolSet = {
    read: tool({
      inputSchema: z.object({}),
      execute: async () => {
        if (stopDuring === "tool") {
          await stop(t, ids.threadId);
        }
        return "file contents";
      },
    }),
  };
  const ctx = {
    runQuery: async (ref: FunctionReference<"query">, args: Record<string, unknown>) => {
      if (checkFails && calls === 1) {
        throw new Error("Lost connection");
      }
      return await t.query(ref, args);
    },
    runMutation: async (ref: FunctionReference<"mutation">, args: Record<string, unknown>) => {
      if (
        stopDuring === "toolWrite" &&
        getFunctionName(ref) === "chat/streaming:appendAssistantToolCallEvent" &&
        args.type === "end"
      ) {
        // The SDK reads ahead, so the next request goes out during this write.
        await secondCallSent;
        await stop(t, ids.threadId);
        await secondCallAborted;
      }
      return await t.mutation(ref, args);
    },
  } as unknown as ActionCtx;
  const controller = createReplyStreamController(ctx, ids);
  controller.startCancellationPolling();

  const outcome = await controller.consume({
    threadId: ids.threadId,
    groundingAudit: { ownerTokenIdentifier: OWNER },
    modelChoice: { provider: "openai", modelName: "gpt-5.5", reasoningEffort: undefined, capability: "sandbox" },
    systemPrompt: "System prompt",
    userPromptText: "User prompt",
    sandboxTools: tools,
  });
  controller.stopCancellationPolling();

  const cutOffStep = requests === 2;
  const inputTokens = 400 + (cutOffStep ? utf8Tokens("System promptUser prompt") : 0);
  const outputTokens = 90 + (cutOffStep ? utf8Tokens(TEXT) : 0);
  expect(calls).toBe(requests);
  expect(outcome.kind).toBe("cancelled");
  expect(outcome.usage).toMatchObject({ inputTokens, outputTokens, cachedInputTokens: 600 });
  expect(outcome.usage.reasoningTokens).toBeUndefined();
  expect(outcome.usage.costUsd).toBeCloseTo(
    estimateCostUsd("openai", "gpt-5.5", { inputTokens, outputTokens, cachedInputTokens: 600 })!,
    10,
  );
});

test.each([
  { ending: "stopped", writeFails: false },
  { ending: "stopped", writeFails: true },
  { ending: "deleted", writeFails: false },
])(
  "a reply $ending while saving a finished step keeps what that step produced (a later write fails: $writeFails)",
  async ({ ending, writeFails }) => {
    const t = createRateLimitedTestConvex();
    const ids = await seedReply(t);
    await t.mutation(internal.chat.streaming.markAssistantReplyRunning, {
      assistantMessageId: ids.assistantMessageId,
      jobId: ids.jobId,
    });
    const repositoryId = await insertTestRepository(t, { ownerTokenIdentifier: OWNER });
    const sandboxId = await t.run(
      async (ctx) =>
        await ctx.db.insert("sandboxes", {
          repositoryId,
          ownerTokenIdentifier: OWNER,
          provider: "daytona",
          sourceAdapter: "git_clone",
          remoteId: "remote",
          status: "ready",
          workDir: "/workspace",
          repoPath: "/workspace/repo",
          cpuLimit: 2,
          memoryLimitGiB: 4,
          diskLimitGiB: 10,
          ttlExpiresAt: Date.now() + 60_000,
          autoStopIntervalMinutes: 10,
          autoArchiveIntervalMinutes: 60,
          autoDeleteIntervalMinutes: 1440,
          networkBlockAll: false,
        }),
    );
    const toolCallIds = ["a", "b", "c"];
    let requests = 0;
    mocks.model = new MockLanguageModelV3({
      doStream: async ({ abortSignal }) => {
        abortSignal?.throwIfAborted();
        requests += 1;
        const chunks: StreamPart[] = [
          ...textParts(TEXT),
          { type: "text-delta", id: "1", delta: TEXT },
          { type: "text-end", id: "1" },
          { type: "reasoning-start", id: "2" },
          { type: "reasoning-delta", id: "2", delta: TEXT },
          { type: "reasoning-delta", id: "2", delta: TEXT },
          { type: "reasoning-end", id: "2" },
          ...toolCallIds.map(
            (toolCallId): StreamPart => ({ type: "tool-call", toolCallId, toolName: "read", input: "{}" }),
          ),
          {
            type: "finish",
            finishReason: { unified: "tool-calls", raw: undefined },
            usage: {
              inputTokens: { total: 1_000, noCache: 1_000, cacheRead: undefined, cacheWrite: undefined },
              outputTokens: { total: 90, text: 90, reasoning: undefined },
            },
          },
        ];
        return { stream: simulateReadableStream({ chunks }) };
      },
    });
    let notifyNoticed = () => {};
    const noticed = new Promise<void>((resolve) => {
      notifyNoticed = resolve;
    });
    let firstWrite = true;
    let reasoningWrites = 0;
    const ctx = {
      runQuery: async (ref: FunctionReference<"query">, args: Record<string, unknown>) => {
        const result = await t.query(ref, args);
        if (
          getFunctionName(ref) === "chat/streaming:getJobCancellationStatus" &&
          (result.cancelled || result.jobMissing)
        ) {
          // After the controller has handled this result.
          setTimeout(notifyNoticed, 0);
        }
        return result;
      },
      runMutation: async (ref: FunctionReference<"mutation">, args: Record<string, unknown>) => {
        // The SDK reads ahead, so the whole step finishes during the first write.
        if (firstWrite && getFunctionName(ref) === "chat/streaming:markAssistantFirstContentAt") {
          firstWrite = false;
          if (ending === "stopped") {
            await stop(t, ids.threadId);
          } else {
            await t.run(async (ctx) => await ctx.db.delete(ids.jobId));
          }
          await noticed;
        }
        if (getFunctionName(ref) === "chat/streaming:appendAssistantReasoningDelta") {
          reasoningWrites += 1;
        }
        if (
          writeFails &&
          getFunctionName(ref) === "chat/streaming:appendAssistantToolCallEvent" &&
          args.toolCallId === "a" &&
          args.type === "start"
        ) {
          throw new Error("Lost connection");
        }
        return await t.mutation(ref, args);
      },
    } as unknown as ActionCtx;

    const controller = createReplyStreamController(ctx, ids);
    const outcome = await controller.consume({
      threadId: ids.threadId,
      groundingAudit: {
        ownerTokenIdentifier: OWNER,
        sandboxTooling: { sandboxId, remoteId: "remote", repoPath: "/workspace/repo" },
      },
      modelChoice: { provider: "openai", modelName: "gpt-5.5", reasoningEffort: undefined, capability: "sandbox" },
      systemPrompt: "System prompt",
      userPromptText: "User prompt",
      sandboxTools: { read: tool({ inputSchema: z.object({}), execute: async () => "file contents" }) },
    });

    // Only the check between steps can have noticed: the poll was never started.
    expect(requests).toBe(1);
    expect(outcome.usage).toMatchObject({ inputTokens: 1_000, outputTokens: 90 });
    const saved = await t.run(async (ctx) => ({
      events: await ctx.db.query("messageToolCallEvents").take(20),
      audit: await ctx.db.query("sandboxToolCallLog").take(20),
    }));
    const finished = saved.events.filter((event) => event.type === "end").map((event) => event.toolCallId);
    if (ending === "stopped") {
      expect(outcome).toMatchObject({ kind: "cancelled", finalDelta: TEXT + TEXT });
      expect(finished.sort()).toEqual(toolCallIds);
      expect(saved.audit).toHaveLength(toolCallIds.length);
      // A backlog is written in one go, so it does not delay the settlement.
      expect(reasoningWrites).toBe(1);
    } else {
      expect(outcome.kind).toBe("aborted_orphan");
      expect(saved).toEqual({ events: [], audit: [] });
    }
  },
);
