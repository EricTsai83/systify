/// <reference types="vite/client" />

/**
 * What a stopped reply costs, through the real gateway and the real AI SDK.
 * Only the provider model is faked, because the behavior under test is what the
 * SDK reports after an abort: nothing for the step that was cut off.
 */

import { tool, type ToolSet } from "ai";
import { MockLanguageModelV3, simulateReadableStream } from "ai/test";
import { getFunctionName, type FunctionReference } from "convex/server";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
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

/** One finished tool step: text, a call to `read`, and the usage the provider reported. */
const toolStepParts: StreamPart[] = [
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

/** A running reply read by a real controller, counting concurrency slot releases. */
async function startController(
  t: SystifyTestConvex,
  execute: () => Promise<string>,
  beforeCall: (name: string) => Promise<void> = async () => {},
) {
  const ids = await seedReply(t);
  await t.mutation(internal.chat.streaming.markAssistantReplyRunning, {
    assistantMessageId: ids.assistantMessageId,
    jobId: ids.jobId,
  });
  let slotReleases = 0;
  const ctx = {
    runQuery: async (ref: FunctionReference<"query">, args: Record<string, unknown>) => {
      await beforeCall(getFunctionName(ref));
      return await t.query(ref, args);
    },
    runMutation: async (ref: FunctionReference<"mutation">, args: Record<string, unknown>) => {
      if (getFunctionName(ref) === "lib/rateLimit:releaseLlmConcurrency") {
        slotReleases += 1;
      }
      await beforeCall(getFunctionName(ref));
      return await t.mutation(ref, args);
    },
  } as unknown as ActionCtx;
  const controller = createReplyStreamController(ctx, ids);
  const consume = () =>
    controller.consume({
      threadId: ids.threadId,
      groundingAudit: { ownerTokenIdentifier: OWNER },
      modelChoice: { provider: "openai", modelName: "gpt-5.5", reasoningEffort: undefined, capability: "sandbox" },
      systemPrompt: "System prompt",
      userPromptText: "User prompt",
      sandboxTools: { read: tool({ inputSchema: z.object({}), execute }) },
    });
  return { ids, controller, consume, slotReleases: () => slotReleases };
}

describe("when the provider or a tool never answers", () => {
  const never = () => new Promise<never>(() => {});
  /** Long enough for any time limit, were one to apply without Stop. */
  const LONG_WAIT_MS = 10 * 60_000;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  test.each([
    { name: "the provider ignores the abort mid-answer", hangs: "stream" },
    { name: "the provider never starts answering", hangs: "request" },
    { name: "a tool never returns", hangs: "tool" },
  ])("Stop settles within seconds with what is known, when $name", async ({ hangs }) => {
    const t = createRateLimitedTestConvex();
    mocks.model = new MockLanguageModelV3({
      doStream: async () => {
        if (hangs === "request") {
          return await never();
        }
        const parts = hangs === "tool" ? toolStepParts : textParts(TEXT);
        return {
          stream: new ReadableStream<StreamPart>({
            start(controller) {
              parts.forEach((part) => controller.enqueue(part));
              if (hangs === "tool") {
                controller.close();
              }
            },
          }),
        };
      },
    });
    const { ids, controller, consume, slotReleases } = await startController(t, never);
    controller.startCancellationPolling();
    const settled = vi.fn();
    const outcomePromise = consume();
    void outcomePromise.then(settled);

    await vi.advanceTimersByTimeAsync(LONG_WAIT_MS);
    expect(settled).not.toHaveBeenCalled();
    expect(slotReleases()).toBe(0);

    await stop(t, ids.threadId);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(settled).toHaveBeenCalledTimes(1);

    const outcome = await outcomePromise;
    const text = { stream: TEXT, tool: "Reading the file. ", request: "" }[hangs] ?? "";
    const saved = await t.run(async (ctx) => (await ctx.db.query("messageStreamChunks").take(5)).map((c) => c.text));
    expect(outcome.kind).toBe("cancelled");
    expect(saved.join("") + controller.getBufferedText()).toBe(text);
    expect(outcome.usage).toMatchObject(
      {
        request: {},
        stream: { inputTokens: utf8Tokens("System promptUser prompt"), outputTokens: utf8Tokens(text) },
        // The request had finished, so its usage is exact even though the tool hangs.
        tool: { inputTokens: 400, outputTokens: 90, cachedInputTokens: 600 },
      }[hangs] ?? {},
    );
    expect(outcome.usage.costUsd === undefined).toBe(hangs === "request");

    controller.stopCancellationPolling();
    await vi.advanceTimersByTimeAsync(LONG_WAIT_MS);
    expect(slotReleases()).toBe(1);
  });

  test("a slow reply that is not stopped still finishes normally", async () => {
    const t = createRateLimitedTestConvex();
    mocks.model = new MockLanguageModelV3({
      doStream: async () => ({
        stream: new ReadableStream<StreamPart>({
          start(controller) {
            textParts("Slow ").forEach((part) => controller.enqueue(part));
            setTimeout(() => {
              controller.enqueue({ type: "text-delta", id: "1", delta: "answer." });
              controller.enqueue({ type: "text-end", id: "1" });
              controller.enqueue(toolStepParts.at(-1) as StreamPart);
              controller.close();
            }, LONG_WAIT_MS);
          },
        }),
      }),
    });
    const { controller, consume, slotReleases } = await startController(t, never);
    controller.startCancellationPolling();
    const outcomePromise = consume();
    await vi.advanceTimersByTimeAsync(LONG_WAIT_MS + 1_000);
    controller.stopCancellationPolling();
    expect(await outcomePromise).toMatchObject({
      kind: "completed",
      finalDelta: "Slow answer.",
      usage: { inputTokens: 400, outputTokens: 90 },
    });
    expect(slotReleases()).toBe(1);
  });
});

/** Streams `parts`, then drops the connection like a provider whose socket closed. */
function droppedStream(parts: StreamPart[], beforeDrop: () => Promise<unknown> = async () => {}) {
  let sent = false;
  return new ReadableStream<StreamPart>({
    async pull(controller) {
      if (!sent) {
        sent = true;
        parts.forEach((part) => controller.enqueue(part));
        return;
      }
      await beforeDrop();
      controller.error(new TypeError("terminated"));
    },
  });
}

describe("a reply that fails on its own", () => {
  test.each([
    { name: "while it is being read", failWrite: false },
    { name: "after a failed write ended the read", failWrite: true },
  ])("settles at once when the connection drops mid-answer $name", async ({ failWrite }) => {
    const t = createRateLimitedTestConvex();
    let notifyWriteFailed = () => {};
    const writeFailed = new Promise<void>((resolve) => {
      notifyWriteFailed = resolve;
    });
    mocks.model = new MockLanguageModelV3({
      doStream: async () => ({
        stream: droppedStream(textParts("Hello"), async () => {
          if (failWrite) {
            await writeFailed;
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
        }),
      }),
    });
    const { consume, slotReleases } = await startController(
      t,
      async () => "",
      async (name) => {
        if (failWrite && name === "chat/streaming:markAssistantFirstContentAt") {
          notifyWriteFailed();
          throw new Error("Lost connection");
        }
      },
    );

    expect(await consume()).toMatchObject({
      kind: "failed",
      errorMessage: failWrite ? "Lost connection" : "terminated",
      usage: {},
    });
    expect(slotReleases()).toBe(1);
  });

  test.each(["rejects the request", "drops the connection"])(
    "is charged for its finished steps when the provider %s in the next one",
    async (ending) => {
      const t = createRateLimitedTestConvex();
      let calls = 0;
      mocks.model = new MockLanguageModelV3({
        doStream: async () => {
          calls += 1;
          if (calls === 1) {
            return { stream: simulateReadableStream({ chunks: toolStepParts }) };
          }
          if (ending === "rejects the request") {
            throw new Error("Overloaded");
          }
          return { stream: droppedStream(textParts("Hello")) };
        },
      });
      const { consume, slotReleases } = await startController(t, async () => "file contents");

      const outcome = await consume();

      expect(outcome.kind).toBe("failed");
      // The step that failed is not estimated.
      expect(outcome.usage).toMatchObject({ inputTokens: 400, outputTokens: 90, cachedInputTokens: 600 });
      expect(outcome.usage.costUsd).toBeCloseTo(
        estimateCostUsd("openai", "gpt-5.5", { inputTokens: 400, outputTokens: 90, cachedInputTokens: 600 })!,
        10,
      );
      expect(slotReleases()).toBe(1);
    },
  );
});

test("no further request is sent once a write has failed, and the finished step is charged", async () => {
  const t = createRateLimitedTestConvex();
  let requests = 0;
  mocks.model = new MockLanguageModelV3({
    doStream: async ({ abortSignal }) => {
      // Like `fetch`, which sends nothing for a signal that is already aborted.
      abortSignal?.throwIfAborted();
      requests += 1;
      return { stream: simulateReadableStream({ chunks: toolStepParts }) };
    },
  });
  const { consume, slotReleases } = await startController(
    t,
    // Long enough for the write to fail before the next request.
    async () => await new Promise((resolve) => setTimeout(() => resolve("file contents"), 20)),
    async (name) => {
      if (name === "chat/streaming:markAssistantFirstContentAt") {
        throw new Error("Lost connection");
      }
    },
  );

  const usage = { inputTokens: 400, outputTokens: 90, cachedInputTokens: 600 };
  expect(await consume()).toMatchObject({ kind: "failed", errorMessage: "Lost connection", usage });
  expect(requests).toBe(1);
  expect(slotReleases()).toBe(1);
});

test("no further request is sent when the write fails during the check before it", async () => {
  const t = createRateLimitedTestConvex();
  let requests = 0;
  mocks.model = new MockLanguageModelV3({
    doStream: async ({ abortSignal }) => {
      abortSignal?.throwIfAborted();
      requests += 1;
      return { stream: simulateReadableStream({ chunks: toolStepParts }) };
    },
  });
  let notifyChecking = () => {};
  const checking = new Promise<void>((resolve) => {
    notifyChecking = resolve;
  });
  let checks = 0;
  const { consume } = await startController(
    t,
    async () => "file contents",
    async (name) => {
      if (name === "chat/streaming:markAssistantFirstContentAt") {
        await checking;
        throw new Error("Lost connection");
      }
      if (name === "chat/streaming:getJobCancellationStatus" && (checks += 1) === 2) {
        notifyChecking();
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    },
  );
  expect(await consume()).toMatchObject({ kind: "failed", errorMessage: "Lost connection" });
  expect(requests).toBe(1);
});

test.each([
  { ending: "error", reported: true },
  { ending: "error", reported: false },
  { ending: "other", reported: false },
] as const)(
  "no further request is sent after a tool step the provider could not finish ($ending, usage reported: $reported)",
  async ({ ending, reported }) => {
    let requests = 0;
    mocks.model = new MockLanguageModelV3({
      doStream: async ({ abortSignal }) => {
        abortSignal?.throwIfAborted();
        requests += 1;
        const chunks = toolStepParts.map((part): StreamPart => {
          if (part.type !== "finish") {
            return part;
          }
          const unreported = {
            inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
            outputTokens: { total: undefined, text: undefined, reasoning: undefined },
          };
          return {
            ...part,
            finishReason: { unified: ending, raw: undefined },
            usage: reported ? part.usage : unreported,
          };
        });
        return { stream: simulateReadableStream({ chunks }) };
      },
    });
    const { consume, slotReleases } = await startController(
      createRateLimitedTestConvex(),
      async () => "file contents",
      async (name) => {
        // The SDK is ready for the next request before the controller reads this step's end.
        if (name === "chat/streaming:appendAssistantToolCallEvent") {
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      },
    );

    const outcome = await consume();

    expect(requests).toBe(1);
    expect(outcome).toMatchObject({
      kind: "failed",
      finalDelta: "Reading the file. ",
      errorMessage: expect.stringContaining("Try sending your message again."),
      usage: reported ? { inputTokens: 400, outputTokens: 90, cachedInputTokens: 600 } : {},
    });
    expect(outcome.usage.costUsd === undefined).toBe(!reported);
    expect(slotReleases()).toBe(1);
  },
);

describe("through the real provider SDK", () => {
  /** Uses the real provider with a response that sends `events` and then closes normally. */
  async function useProvider(provider: "openai" | "anthropic", events: { type: string }[]) {
    const body = events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
    const options = {
      apiKey: "test",
      fetch: async () => new Response(body, { headers: { "content-type": "text/event-stream" } }),
    };
    if (provider === "openai") {
      const { createOpenAI } = await vi.importActual<typeof import("@ai-sdk/openai")>("@ai-sdk/openai");
      mocks.model = createOpenAI(options)("gpt-5.5");
    } else {
      const { createAnthropic } = await vi.importActual<typeof import("@ai-sdk/anthropic")>("@ai-sdk/anthropic");
      mocks.model = createAnthropic(options)("claude-sonnet-4-5");
    }
  }

  const openaiText = [
    { type: "response.created", response: { id: "r", created_at: 1, model: "gpt-5.5" } },
    { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "m" } },
    { type: "response.output_text.delta", item_id: "m", output_index: 0, content_index: 0, delta: "Partial" },
  ];
  const openaiFailed = (usage: unknown) => ({
    type: "response.failed",
    sequence_number: 4,
    response: { error: { code: "server_error", message: "Failed" }, incomplete_details: null, usage },
  });
  const anthropicText = [
    {
      type: "message_start",
      message: { id: "m", model: "claude", role: "assistant", usage: { input_tokens: 100, output_tokens: 1 } },
    },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Partial" } },
  ];
  const anthropicEnd = [
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 7 } },
    { type: "message_stop" },
  ];

  test.each([
    { name: "OpenAI fails before answering", provider: "openai", events: [openaiFailed(null)], text: "" },
    {
      name: "OpenAI fails mid-answer",
      provider: "openai",
      events: [...openaiText, openaiFailed(null)],
      text: "Partial",
    },
    {
      name: "OpenAI fails and reports usage",
      provider: "openai",
      events: [...openaiText, openaiFailed({ input_tokens: 100, output_tokens: 7 })],
      text: "Partial",
      usage: { inputTokens: 100, outputTokens: 7 },
    },
    { name: "OpenAI cuts the answer short", provider: "openai", events: openaiText, text: "Partial" },
    { name: "Anthropic cuts the answer short", provider: "anthropic", events: anthropicText, text: "Partial" },
  ] as const)(
    "a reply fails and is charged only reported usage when $name",
    async ({ provider, events, text, ...rest }) => {
      await useProvider(provider, [...events]);
      const { consume, slotReleases } = await startController(createRateLimitedTestConvex(), async () => "");
      const outcome = await consume();
      expect(outcome).toMatchObject({ kind: "failed", finalDelta: text });
      if ("usage" in rest && rest.usage) {
        expect(outcome.usage).toMatchObject(rest.usage);
      } else {
        expect(outcome.usage.costUsd).toBeUndefined();
      }
      expect(slotReleases()).toBe(1);
    },
  );

  test("a complete answer is completed with its reported usage", async () => {
    await useProvider("anthropic", [...anthropicText, ...anthropicEnd]);
    const { consume } = await startController(createRateLimitedTestConvex(), async () => "");
    expect(await consume()).toMatchObject({
      kind: "completed",
      finalDelta: "Partial",
      usage: { inputTokens: 100, outputTokens: 7 },
    });
  });
});

test.each([{ answered: false }, { answered: true }])(
  "a Stop that ends cleanly leaves no timer behind (model already finished: $answered)",
  async ({ answered }) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const t = createRateLimitedTestConvex();
      mocks.model = new MockLanguageModelV3({
        doStream: async ({ abortSignal }) => ({
          stream: answered
            ? simulateReadableStream({ chunks: toolStepParts.filter((part) => part.type !== "tool-call") })
            : hangingStream(textParts(TEXT), abortSignal, async () => {}),
        }),
      });
      const { ids, controller, consume } = await startController(
        t,
        async () => "",
        async (name) => {
          // Keeps the reply open until the poll has seen the Stop.
          if (answered && name === "chat/streaming:markAssistantFirstContentAt") {
            await new Promise((resolve) => setTimeout(resolve, 1_500));
          }
        },
      );
      const timersBefore = vi.getTimerCount();
      controller.startCancellationPolling();
      const outcome = consume();
      await vi.advanceTimersByTimeAsync(100);
      await stop(t, ids.threadId);
      await vi.advanceTimersByTimeAsync(2_000);
      expect((await outcome).kind).toBe("cancelled");
      controller.stopCancellationPolling();
      expect(vi.getTimerCount()).toBe(timersBefore);
    } finally {
      vi.useRealTimers();
    }
  },
);

test("usage reported while a slow write outlasts the time limit after Stop is kept", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const t = createRateLimitedTestConvex();
    let calls = 0;
    mocks.model = new MockLanguageModelV3({
      doStream: async ({ abortSignal }) => {
        calls += 1;
        const stream =
          calls === 1
            ? simulateReadableStream({ chunks: toolStepParts })
            : hangingStream(textParts(TEXT), abortSignal, async () => {});
        return { stream };
      },
    });
    let slowWrites = 0;
    const { ids, controller, consume } = await startController(
      t,
      async () => "file contents",
      async (name) => {
        if (name === "chat/streaming:appendAssistantToolCallEvent" && (slowWrites += 1) === 1) {
          await new Promise((resolve) => setTimeout(resolve, 30_000));
        }
      },
    );
    controller.startCancellationPolling();
    const outcomePromise = consume();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(calls).toBe(2);
    await stop(t, ids.threadId);
    await vi.advanceTimersByTimeAsync(40_000);
    controller.stopCancellationPolling();
    expect((await outcomePromise).usage).toMatchObject({
      inputTokens: 400 + utf8Tokens("System promptUser prompt"),
      outputTokens: 90 + utf8Tokens(TEXT),
      cachedInputTokens: 600,
    });
  } finally {
    vi.useRealTimers();
  }
});

test.each(["stopped", "dropped"] as const)(
  "parallel tools that return after the provider stream broke (%s) leave no unhandled rejection",
  async (ending) => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      const t = createRateLimitedTestConvex();
      const returnTools: Array<(value: string) => void> = [];
      let bothRunning = () => {};
      const toolsRunning = new Promise<void>((resolve) => {
        bothRunning = resolve;
      });
      const calls: StreamPart[] = ["a", "b"].map((toolCallId) => ({
        type: "tool-call",
        toolCallId,
        toolName: "read",
        input: "{}",
      }));
      mocks.model = new MockLanguageModelV3({
        doStream: async ({ abortSignal }) => ({
          stream:
            ending === "stopped"
              ? hangingStream([...textParts("Hi"), ...calls], abortSignal, async () => await stop(t, ids.threadId))
              : droppedStream([...textParts("Hi"), ...calls], () => toolsRunning),
        }),
      });
      const { ids, controller, consume } = await startController(t, async () => {
        return await new Promise<string>((resolve) => {
          if (returnTools.push(resolve) === 2) {
            bothRunning();
          }
        });
      });
      controller.startCancellationPolling();
      expect((await consume()).kind).toBe(ending === "stopped" ? "cancelled" : "failed");
      controller.stopCancellationPolling();

      expect(returnTools).toHaveLength(2);
      for (const returnTool of returnTools) {
        returnTool("late result");
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  },
);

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
