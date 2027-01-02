/// <reference types="vite/client" />

/**
 * What Stop does to the user's budget, from a real send through the real
 * action, reply session, stream controller and LLM gateway. Only the provider's
 * model and Daytona are faked.
 */

import { MockLanguageModelV3 } from "ai/test";
import { getFunctionName, type FunctionReference } from "convex/server";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import type { ActionCtx } from "../_generated/server";
import { insertTestRepository } from "../../test/convex/fixtures";
import { createRateLimitedTestConvex, type SystifyTestConvex } from "../../test/convex/harness";
import { withPausedConvexScheduler } from "../../test/convex/scheduler";
import { runAssistantReplySession } from "./replySession";

const mocks = vi.hoisted(() => ({
  doStream: vi.fn(),
  ensureSandboxReady: vi.fn(),
}));

vi.mock("@ai-sdk/openai", () => ({
  openai: () => new MockLanguageModelV3({ doStream: mocks.doStream }),
}));
vi.mock("../lib/providerEnv", () => ({ hasProviderApiKey: () => true }));
vi.mock("../lib/sandboxLiveness", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/sandboxLiveness")>()),
  ensureSandboxReady: mocks.ensureSandboxReady,
}));

const OWNER = "user|reply-cancel-budget";
const RESERVATION_USD = 0.05;

type StreamPart =
  Awaited<ReturnType<MockLanguageModelV3["doStream"]>>["stream"] extends ReadableStream<infer Part> ? Part : never;

/** A turn queued by the real send, under a hard cap that fits one reservation. */
async function queueTurn(options: { groundSandbox?: boolean } = {}) {
  const t = createRateLimitedTestConvex();
  await t.run(async (ctx) => {
    await ctx.db.insert("userAccessProfiles", {
      ownerTokenIdentifier: OWNER,
      email: "owner@example.com",
      plan: "internal",
      billingStatus: "none",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
  });
  const viewer = t.withIdentity({ tokenIdentifier: OWNER });
  await viewer.mutation(api.lib.userCost.updateViewerUsageProfile, {
    cycleAnchorDay: 1,
    timeZone: "UTC",
    budgetUsd: RESERVATION_USD,
    hardCapEnabled: true,
  });
  const repositoryId = options.groundSandbox
    ? await insertTestRepository(t, { ownerTokenIdentifier: OWNER, importStatus: "completed", defaultBranch: "main" })
    : undefined;
  const sandboxId = repositoryId ? await insertSandbox(t, repositoryId) : undefined;
  const ids = await withPausedConvexScheduler(
    async () =>
      await viewer.mutation(api.chat.send.sendMessageStartingNewThread, {
        content: "Hello",
        mode: "discuss",
        provider: "openai",
        modelName: "gpt-5.5",
        ...(repositoryId ? { repositoryId, groundSandbox: true } : {}),
      }),
  );
  const args = {
    threadId: ids.threadId,
    userMessageId: ids.userMessageId,
    assistantMessageId: ids.assistantMessageId,
    jobId: ids.jobId,
  };
  return {
    t,
    args,
    sandboxId,
    stop: async () => await viewer.mutation(api.chat.cancel.cancelInFlightReply, { threadId: ids.threadId }),
    runAction: async () => await t.action(internal.chat.generation.generateAssistantReply, args),
    sendAgain: async () =>
      await withPausedConvexScheduler(
        async () =>
          await viewer.mutation(api.chat.send.sendMessage, {
            threadId: ids.threadId,
            content: "Again",
            mode: "discuss",
          }),
      ),
    read: async () =>
      await t.run(async (ctx) => {
        const period = await ctx.db.query("userUsageBudgetPeriods").unique();
        const reservation = await ctx.db
          .query("userUsageBudgetReservations")
          .withIndex("by_sourceId", (q) => q.eq("sourceId", `message:${ids.assistantMessageId}`))
          .unique();
        return {
          message: await ctx.db.get(ids.assistantMessageId),
          job: await ctx.db.get(ids.jobId),
          streams: await ctx.db.query("messageStreams").take(5),
          chunks: await ctx.db.query("messageStreamChunks").take(5),
          events: await ctx.db.query("userUsageEvents").take(5),
          reservation: reservation?.status,
          reservedUsd: period?.reservedUsd,
          spentUsd: period?.spentUsd,
        };
      }),
  };
}

type Turn = Awaited<ReturnType<typeof queueTurn>>;

async function insertSandbox(t: SystifyTestConvex, repositoryId: Id<"repositories">) {
  return await t.run(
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
}

async function expectFullRefund(turn: Turn) {
  const state = await turn.read();
  expect(state).toMatchObject({
    message: { status: "cancelled", errorMessage: "Cancelled by user." },
    job: { status: "cancelled" },
    streams: [],
    chunks: [],
    events: [],
    reservation: "released",
    reservedUsd: 0,
    spentUsd: 0,
  });
  expect(state.message?.estimatedCostUsd).toBeUndefined();
  return state;
}

async function settleAgain(turn: Turn) {
  const { assistantMessageId, jobId, threadId } = turn.args;
  const late = { assistantMessageId, jobId, finalDelta: "late", inputTokens: 9, outputTokens: 9, costUsd: 1 };
  await turn.t.mutation(internal.chat.streaming.markAssistantReplyCancelled, late);
  await turn.t.mutation(internal.chat.streaming.failAssistantReply, { ...late, errorMessage: "late" });
  await turn.t.mutation(internal.chat.streaming.finalizeAssistantReply, { ...late, threadId });
}

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  for (const mock of Object.values(mocks)) {
    mock.mockReset();
  }
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Stop before the model starts returns the whole reservation", () => {
  test("while queued, and the next message fits under the hard cap", async () => {
    const turn = await queueTurn();
    expect((await turn.read()).reservedUsd).toBe(RESERVATION_USD);

    expect(await turn.stop()).toMatchObject({ cancelled: true });
    const stopped = await expectFullRefund(turn);

    // A second Stop, and the scheduled action that wakes up too late.
    expect(await turn.stop()).toEqual({ cancelled: false });
    await turn.runAction();
    expect(mocks.doStream).not.toHaveBeenCalled();
    expect(await turn.read()).toEqual(stopped);

    const again = await turn.sendAgain();
    if (!("userMessageId" in again)) {
      throw new Error("The second message was not queued");
    }
    expect((await turn.read()).reservedUsd).toBe(RESERVATION_USD);

    // The cancellation notice is UI copy, so the model must not see it as a reply.
    const context = await turn.t.query(internal.chat.context.getReplyContext, {
      threadId: turn.args.threadId,
      userMessageId: again.userMessageId,
    });
    expect(context.messages.map((message) => message.content)).toEqual(["Hello", "Again"]);
  });

  test.each(["finishes", "fails"] as const)("while the sandbox is prepared and preparation %s", async (ending) => {
    const turn = await queueTurn({ groundSandbox: true });
    mocks.ensureSandboxReady.mockImplementation(async () => {
      await turn.stop();
      if (ending === "fails") {
        throw new Error("Sandbox unavailable");
      }
      return { sandboxId: turn.sandboxId, remoteId: "remote", repoPath: "/workspace/repo" };
    });

    await turn.runAction();

    expect(mocks.ensureSandboxReady).toHaveBeenCalled();
    expect(mocks.doStream).not.toHaveBeenCalled();
    const stopped = await expectFullRefund(turn);
    await turn.stop();
    await settleAgain(turn);
    expect(await turn.read()).toEqual(stopped);
    await expect(turn.sendAgain()).resolves.toHaveProperty("jobId");
  });

  test("while the gateway is still acquiring a slot for the request", async () => {
    const turn = await queueTurn();
    await turn.t.mutation(internal.chat.streaming.markAssistantReplyRunning, {
      assistantMessageId: turn.args.assistantMessageId,
      jobId: turn.args.jobId,
    });
    let notifyNoticed = () => {};
    const noticed = new Promise<void>((resolve) => {
      notifyNoticed = resolve;
    });
    const ctx = {
      runQuery: async (ref: FunctionReference<"query">, args: Record<string, unknown>) => {
        const result = await turn.t.query(ref, args);
        if (getFunctionName(ref) === "chat/streaming:getJobCancellationStatus" && result.cancelled) {
          // After the controller has handled this result.
          setTimeout(notifyNoticed, 0);
        }
        return result;
      },
      runMutation: async (ref: FunctionReference<"mutation">, args: Record<string, unknown>) => {
        const result = await turn.t.mutation(ref, args);
        if (getFunctionName(ref) === "lib/rateLimit:acquireLlmConcurrency") {
          await turn.stop();
          await noticed;
        }
        return result;
      },
    } as unknown as ActionCtx;
    // Like `fetch`, an already aborted signal rejects before anything is sent.
    const requestSent = vi.fn();
    mocks.doStream.mockImplementation(async ({ abortSignal }: { abortSignal?: AbortSignal }) => {
      abortSignal?.throwIfAborted();
      requestSent();
      throw new Error("The request was sent after Stop");
    });

    await runAssistantReplySession(ctx, turn.args);

    expect(requestSent).not.toHaveBeenCalled();
    await expectFullRefund(turn);
  });
});

test("Stop after the model starts keeps the reservation until the reported usage is charged once", async () => {
  const turn = await queueTurn();
  mocks.doStream.mockImplementation(async () => ({
    stream: new ReadableStream<StreamPart>({
      async start(controller) {
        controller.enqueue({ type: "stream-start", warnings: [] });
        controller.enqueue({ type: "text-start", id: "1" });
        controller.enqueue({ type: "text-delta", id: "1", delta: "Done." });
        await turn.stop();
        await turn.stop();
        // The model is already spending, so Stop itself must not refund.
        expect(await turn.read()).toMatchObject({ reservation: "reserved", reservedUsd: RESERVATION_USD });
        controller.enqueue({
          type: "finish",
          finishReason: { unified: "stop", raw: undefined },
          usage: {
            inputTokens: { total: 1_000, noCache: 1_000, cacheRead: undefined, cacheWrite: undefined },
            outputTokens: { total: 10, text: 10, reasoning: undefined },
          },
        });
        controller.close();
      },
    }),
  }));

  await turn.runAction();

  const state = await turn.read();
  expect(state).toMatchObject({
    message: { status: "cancelled", content: "Done.", errorMessage: "Cancelled by user." },
    job: { status: "cancelled" },
    streams: [],
    chunks: [],
    events: [{ inputTokens: 1_000, outputTokens: 10 }],
    reservation: "settled",
    reservedUsd: 0,
  });
  expect(state.events).toHaveLength(1);
  expect(state.events[0].costUsd).toBeGreaterThan(0);
  expect(state.spentUsd).toBeCloseTo(state.events[0].costUsd, 10);

  await turn.stop();
  await settleAgain(turn);
  expect(await turn.read()).toEqual(state);
});
