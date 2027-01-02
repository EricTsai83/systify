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
import { CHAT_JOB_LEASE_MS, peekSandboxDailyCostForRepository, peekSandboxDailyCostForUser } from "../lib/rateLimit";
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
vi.mock("../daytona", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../daytona")>()),
  getSandboxFsClient: async () => ({}),
}));

const OWNER = "user|reply-cancel-budget";
const RESERVATION_USD = 0.05;

type StreamPart =
  Awaited<ReturnType<MockLanguageModelV3["doStream"]>>["stream"] extends ReadableStream<infer Part> ? Part : never;

/** A turn queued by the real send, under a hard cap that fits one reservation. */
async function queueTurn(options: { attachRepository?: boolean; groundSandbox?: boolean; budgetUsd?: number } = {}) {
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
    budgetUsd: options.budgetUsd ?? RESERVATION_USD,
    hardCapEnabled: true,
  });
  const repositoryId =
    options.attachRepository || options.groundSandbox
      ? await insertTestRepository(t, { ownerTokenIdentifier: OWNER, importStatus: "completed", defaultBranch: "main" })
      : undefined;
  const sandboxId = repositoryId && options.groundSandbox ? await insertSandbox(t, repositoryId) : undefined;
  const ids = await withPausedConvexScheduler(
    async () =>
      await viewer.mutation(api.chat.send.sendMessageStartingNewThread, {
        content: "Hello",
        mode: "discuss",
        provider: "openai",
        modelName: "gpt-5.5",
        ...(repositoryId ? { repositoryId, groundSandbox: options.groundSandbox === true } : {}),
      }),
  );
  const args = {
    threadId: ids.threadId,
    userMessageId: ids.userMessageId,
    assistantMessageId: ids.assistantMessageId,
    jobId: ids.jobId,
  };
  const readTurn = async () =>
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
    });
  return {
    t,
    args,
    sandboxId,
    stop: async () => await viewer.mutation(api.chat.cancel.cancelInFlightReply, { threadId: ids.threadId }),
    runAction: async () => await t.action(internal.chat.generation.generateAssistantReply, args),
    deleteThread: async () =>
      await withPausedConvexScheduler(
        async () => await viewer.mutation(api.chat.threads.deleteThread, { threadId: ids.threadId }),
      ),
    enableSingleTurn: async () =>
      await viewer.mutation(api.chat.threads.updateRepolessThreadAgentProfile, {
        threadId: ids.threadId,
        singleTurnEnabled: true,
      }),
    /** Removes the job as well as the conversation. */
    deleteRepository: async () => {
      if (!repositoryId) {
        throw new Error("This turn has no repository");
      }
      await withPausedConvexScheduler(
        async () => await t.mutation(internal.repositories.cascadeDeleteRepository, { repositoryId }),
      );
      const { job, message } = await readTurn();
      expect({ job, message }).toEqual({ job: null, message: null });
    },
    dailyCents: async () =>
      await t.run(async (ctx) => ({
        user: spentCents(await peekSandboxDailyCostForUser(ctx, OWNER)),
        repository: repositoryId ? spentCents(await peekSandboxDailyCostForRepository(ctx, repositoryId)) : 0,
      })),
    sendAgain: async () =>
      await withPausedConvexScheduler(
        async () =>
          await viewer.mutation(api.chat.send.sendMessage, {
            threadId: ids.threadId,
            content: "Again",
            mode: "discuss",
          }),
      ),
    read: readTurn,
  };
}

function spentCents(budget: { capacityCents: number; remainingCents: number }) {
  return budget.capacityCents - budget.remainingCents;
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

  test.each([
    { name: "and the poll notices", polled: true },
    { name: "and the request would go out before the next poll", polled: false },
    { name: "and the last check before the request fails", polled: false, checkFails: true },
  ])("while the gateway is still acquiring a slot for the request, $name", async ({ polled, checkFails }) => {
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
        if (checkFails && getFunctionName(ref) === "chat/streaming:getJobCancellationStatus") {
          throw new Error("Lost connection");
        }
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
          if (polled) {
            await noticed;
          }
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

const USAGE = {
  inputTokens: { total: 1_000, noCache: 1_000, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 10, text: 10, reasoning: undefined },
};

/** A model that runs `midway` once it is already answering. */
function answerAfter(midway: (abortSignal: AbortSignal | undefined) => Promise<unknown>, text = "Done.") {
  mocks.doStream.mockImplementation(async ({ abortSignal }: { abortSignal?: AbortSignal }) => ({
    stream: new ReadableStream<StreamPart>({
      async start(controller) {
        controller.enqueue({ type: "stream-start", warnings: [] });
        controller.enqueue({ type: "text-start", id: "1" });
        controller.enqueue({ type: "text-delta", id: "1", delta: text });
        await midway(abortSignal);
        if (abortSignal?.aborted) {
          controller.error(abortSignal.reason);
          return;
        }
        controller.enqueue({ type: "finish", finishReason: { unified: "stop", raw: undefined }, usage: USAGE });
        controller.close();
      },
    }),
  }));
}

/** Like `expectFullRefund`, for a reply whose message no longer exists. */
async function expectDeletedReplyRefunded(turn: Turn) {
  expect(await turn.read()).toMatchObject({
    message: null,
    streams: [],
    events: [],
    reservation: "released",
    reservedUsd: 0,
    spentUsd: 0,
  });
}

async function expectDeletedReplyChargedOnce(turn: Turn, usage: object = { inputTokens: 1_000, outputTokens: 10 }) {
  const state = await turn.read();
  expect(state).toMatchObject({
    message: null,
    streams: [],
    events: [{ ownerTokenIdentifier: OWNER, ...usage }],
    reservation: "settled",
    reservedUsd: 0,
  });
  expect(state.events).toHaveLength(1);
  expect(state.events[0].costUsd).toBeGreaterThan(0);
  expect(state.spentUsd).toBeCloseTo(state.events[0].costUsd, 10);
  await settleAgain(turn);
  const { assistantMessageId, jobId } = turn.args;
  await turn.t.mutation(internal.chat.streaming.settleOrphanedReplyUsage, {
    assistantMessageId,
    jobId,
    payer: { ownerTokenIdentifier: OWNER, groundSandbox: false, repositoryId: null },
    outputTokens: 9,
    costUsd: 1,
  });
  expect(await turn.read()).toMatchObject({
    events: state.events,
    reservation: "settled",
    reservedUsd: 0,
    spentUsd: state.spentUsd,
  });
}

describe("a reply whose conversation is deleted still settles its reservation", () => {
  test.each(["finishes", "fails"] as const)(
    "stopped and deleted while the sandbox is prepared, and preparation %s",
    async (ending) => {
      const turn = await queueTurn({ groundSandbox: true });
      mocks.ensureSandboxReady.mockImplementation(async () => {
        await turn.stop();
        await turn.deleteThread();
        if (ending === "fails") {
          throw new Error("Sandbox unavailable");
        }
        return { sandboxId: turn.sandboxId, remoteId: "remote", repoPath: "/workspace/repo" };
      });

      await turn.runAction();

      expect(mocks.ensureSandboxReady).toHaveBeenCalled();
      expect(mocks.doStream).not.toHaveBeenCalled();
      await expectDeletedReplyRefunded(turn);
    },
  );

  test.each([
    { stopped: false, groundSandbox: false },
    { stopped: true, groundSandbox: false },
    { stopped: false, groundSandbox: true },
    { stopped: true, groundSandbox: true },
  ])(
    "deleted after the model starts (stopped: $stopped, sandbox: $groundSandbox)",
    async ({ stopped, groundSandbox }) => {
      const turn = await queueTurn({ groundSandbox });
      mocks.ensureSandboxReady.mockResolvedValue({
        sandboxId: turn.sandboxId,
        remoteId: "remote",
        repoPath: "/workspace/repo",
      });
      answerAfter(async () => {
        if (stopped) {
          await turn.stop();
        }
        await turn.deleteThread();
        // The model is already spending, so deleting must not refund.
        expect(await turn.read()).toMatchObject({ message: null, reservation: "reserved" });
      });

      await turn.runAction();

      expect((await turn.read()).job?.status).toBe(stopped ? "cancelled" : "failed");
      await expectDeletedReplyChargedOnce(turn);
      const { user, repository } = await turn.dailyCents();
      expect(user > 0).toBe(groundSandbox);
      expect(repository > 0).toBe(groundSandbox);
    },
  );

  test("aborts the model when only the conversation is deleted", async () => {
    const turn = await queueTurn();
    answerAfter(async (abortSignal) => {
      await turn.deleteThread();
      await new Promise((resolve) => abortSignal?.addEventListener("abort", resolve));
    });
    await turn.runAction();
    expect((await turn.read()).job?.status).toBe("failed");
    await expectDeletedReplyChargedOnce(turn, { outputTokens: 2 });
  });

  test("charged when the first attempt to settle the usage fails", async () => {
    const turn = await queueTurn();
    const { assistantMessageId, jobId } = turn.args;
    await turn.t.mutation(internal.chat.streaming.markAssistantReplyRunning, { assistantMessageId, jobId });
    answerAfter(turn.deleteThread);
    let attempts = 0;
    const ctx = {
      runQuery: (ref: FunctionReference<"query">, args: Record<string, unknown>) => turn.t.query(ref, args),
      runMutation: async (ref: FunctionReference<"mutation">, args: Record<string, unknown>) => {
        if (getFunctionName(ref) === "chat/streaming:settleOrphanedReplyUsage" && (attempts += 1) === 1) {
          throw new Error("Lost connection");
        }
        return await turn.t.mutation(ref, args);
      },
    } as unknown as ActionCtx;

    await runAssistantReplySession(ctx, turn.args);

    expect(attempts).toBe(2);
    await expectDeletedReplyChargedOnce(turn);
  });

  test.each([
    { name: "stopped before the action starts", stopFirst: true },
    { name: "stopped after the action found nothing to answer", stopFirst: false },
  ])("cleared by single-turn mode while queued, $name", async ({ stopFirst }) => {
    const turn = await queueTurn();
    await turn.enableSingleTurn();
    expect((await turn.read()).message).toBeNull();

    if (stopFirst) {
      await turn.stop();
      await turn.runAction();
    } else {
      await turn.runAction();
      await turn.stop();
    }

    expect(mocks.doStream).not.toHaveBeenCalled();
    await expectDeletedReplyRefunded(turn);
    await expect(turn.sendAgain()).resolves.toHaveProperty("jobId");
  });
});

describe("a reply whose job is deleted with its repository still settles its reservation", () => {
  test("while queued", async () => {
    const turn = await queueTurn({ attachRepository: true });
    await turn.deleteRepository();
    await turn.runAction();
    expect(mocks.doStream).not.toHaveBeenCalled();
    await expectDeletedReplyRefunded(turn);
  });

  test("before the action has read the conversation", async () => {
    const turn = await queueTurn({ attachRepository: true });
    const { assistantMessageId, jobId } = turn.args;
    await turn.t.mutation(internal.chat.streaming.markAssistantReplyRunning, { assistantMessageId, jobId });
    await turn.deleteRepository();
    await turn.t.action(async (ctx) => await runAssistantReplySession(ctx, turn.args));
    expect(mocks.doStream).not.toHaveBeenCalled();
    await expectDeletedReplyRefunded(turn);
  });

  test.each([
    { name: "with its text still buffered", text: "Done." },
    // Its stream row is gone too, so saving this text fails before the poll notices.
    { name: "with text that can no longer be saved", text: "Done. ".repeat(100) },
  ])("after the model starts, when the action notices and aborts it $name", async ({ text }) => {
    const turn = await queueTurn({ attachRepository: true });
    answerAfter(async (abortSignal) => {
      await turn.deleteRepository();
      await new Promise((resolve) => abortSignal?.addEventListener("abort", resolve));
    }, text);
    await turn.runAction();
    // The aborted request reported no usage, so it is estimated like a stopped one.
    const outputTokens = Math.ceil(text.length / 4);
    await expectDeletedReplyChargedOnce(turn, { inputTokens: expect.any(Number), outputTokens });
    expect((await turn.read()).events[0].inputTokens).toBeGreaterThan(0);
  });

  test("after the model starts, when the reply finishes before the action notices", async () => {
    const turn = await queueTurn({ attachRepository: true });
    answerAfter(turn.deleteRepository);
    await turn.runAction();
    await expectDeletedReplyChargedOnce(turn);
  });
});

describe("Stop with an older reply that lost its lease", () => {
  /** An unfinished reply, its lease expired, and a newer one in the same thread. */
  async function queueSecondTurn() {
    const turn = await queueTurn({ budgetUsd: RESERVATION_USD * 2 });
    const { assistantMessageId, jobId } = turn.args;
    await turn.t.mutation(internal.chat.streaming.markAssistantReplyRunning, { assistantMessageId, jobId });
    await turn.t.run(async (ctx) => await ctx.db.patch(jobId, { leaseExpiresAt: Date.now() - 1 }));
    const second = await turn.sendAgain();
    if (!("jobId" in second)) {
      throw new Error("The second message was not queued");
    }
    return { turn, second };
  }

  test.each([
    { name: "queued", running: false, oldLeaseRefreshed: false },
    { name: "running", running: true, oldLeaseRefreshed: false },
    { name: "queued, and the old action wakes up and renews its lease", running: false, oldLeaseRefreshed: true },
    { name: "running, and the old action wakes up and renews its lease", running: true, oldLeaseRefreshed: true },
  ])("stops the newer reply while it is $name", async ({ running, oldLeaseRefreshed }) => {
    const { turn, second } = await queueSecondTurn();
    if (running) {
      await turn.t.mutation(internal.chat.streaming.markAssistantReplyRunning, {
        assistantMessageId: second.assistantMessageId,
        jobId: second.jobId,
      });
    }
    if (oldLeaseRefreshed) {
      await turn.t.run(async (ctx) => {
        await ctx.db.patch(turn.args.jobId, { leaseExpiresAt: Date.now() + 60 * 60_000 });
      });
    }

    expect(await turn.stop()).toMatchObject({ cancelled: true, jobId: second.jobId });

    const state = await turn.t.run(async (ctx) => ({
      secondJob: await ctx.db.get(second.jobId),
      secondMessage: await ctx.db.get(second.assistantMessageId),
    }));
    expect(state).toMatchObject({ secondJob: { status: "cancelled" }, secondMessage: { status: "cancelled" } });
    // The old reply is untouched. A queued reply is refunded here, a running one by its action.
    expect(await turn.read()).toMatchObject({
      job: { status: "running" },
      reservation: "reserved",
      reservedUsd: running ? RESERVATION_USD * 2 : RESERVATION_USD,
    });
  });

  test("still stops an expired reply when it is the only one left", async () => {
    const { turn, second } = await queueSecondTurn();
    await turn.stop();
    expect(await turn.stop()).toMatchObject({ cancelled: true, jobId: turn.args.jobId });
    expect(await turn.stop()).toEqual({ cancelled: false });
    expect(second.jobId).not.toBe(turn.args.jobId);
  });
});

test("a repeated settlement counts once in the sandbox session", async () => {
  const turn = await queueTurn({ groundSandbox: true });
  await startReply(turn);
  const sessionId = await turn.t.run(async (ctx) => {
    const thread = (await ctx.db.get(turn.args.threadId))!;
    const now = Date.now();
    const id = await ctx.db.insert("sandboxSessions", {
      ownerTokenIdentifier: OWNER,
      repositoryId: thread.repositoryId!,
      status: "active",
      startedAt: now,
      lastActivityAt: now,
      idleAutoPauseMinutes: 10,
      spentCents: 0,
    });
    await ctx.db.patch(thread._id, { sandboxSessionId: id });
    return id;
  });
  const { assistantMessageId, jobId, threadId } = turn.args;
  const usage = { inputTokens: 9, outputTokens: 7, costUsd: 0.02 };
  for (let attempt = 0; attempt < 2; attempt += 1) {
    await turn.t.mutation(internal.chat.streaming.finalizeAssistantReply, {
      assistantMessageId,
      jobId,
      threadId,
      finalDelta: "Done.",
      ...usage,
    });
  }
  expect(await turn.t.run(async (ctx) => await ctx.db.get(sessionId))).toMatchObject({ spentCents: 2 });
});

/** Lets the lease run out and runs the sweep's recovery, as if the action went quiet. */
async function recoverAsStale(turn: Turn) {
  const { jobId } = turn.args;
  await turn.t.run(async (ctx) => await ctx.db.patch(jobId, { leaseExpiresAt: Date.now() - 1 }));
  await turn.t.mutation(internal.chat.streaming.recoverStaleChatJob, { jobId });
}

async function startReply(turn: Turn) {
  const { assistantMessageId, jobId } = turn.args;
  await turn.t.mutation(internal.chat.streaming.markAssistantReplyRunning, { assistantMessageId, jobId });
}

/** Runs the check scheduled at send time, as if that time had passed. */
async function runScheduledCheck(turn: Turn) {
  const { assistantMessageId, jobId } = turn.args;
  await turn.t.mutation(internal.chat.streaming.settleAbandonedReply, { assistantMessageId, jobId });
}

/** Text the user can already see, saved by an action that then dies. */
async function streamText(turn: Turn, delta: string) {
  const { assistantMessageId, jobId } = turn.args;
  await turn.t.mutation(internal.chat.streaming.appendAssistantStreamChunk, { assistantMessageId, jobId, delta });
}

const RELEASED = { events: [], reservation: "released", reservedUsd: 0, spentUsd: 0 };

describe("a reply failed by the stale sweep", () => {
  test("is refunded in full while queued, and never starts", async () => {
    const turn = await queueTurn();
    await recoverAsStale(turn);
    const recovered = await turn.read();
    expect(recovered).toMatchObject({ ...RELEASED, message: { status: "failed" }, job: { status: "failed" } });

    await turn.runAction();

    expect(mocks.doStream).not.toHaveBeenCalled();
    expect(await turn.read()).toEqual(recovered);
    await expect(turn.sendAgain()).resolves.toHaveProperty("jobId");
  });

  test.each(["completed", "failed", "cancelled"] as const)(
    "is refunded while running, then charged once when the action reports %s",
    async (report) => {
      const turn = await queueTurn({ groundSandbox: true });
      await startReply(turn);
      await streamText(turn, "Visible text.");
      await recoverAsStale(turn);
      const recovered = await turn.read();
      expect(recovered).toMatchObject({
        ...RELEASED,
        message: { status: "failed", content: "Visible text." },
        job: { status: "failed" },
      });

      const { threadId, assistantMessageId, jobId } = turn.args;
      const late = { assistantMessageId, jobId, finalDelta: "late", inputTokens: 9, outputTokens: 7, costUsd: 0.02 };
      const reportLate = async () => {
        switch (report) {
          case "completed":
            return await turn.t.mutation(internal.chat.streaming.finalizeAssistantReply, { ...late, threadId });
          case "failed":
            return await turn.t.mutation(internal.chat.streaming.failAssistantReply, { ...late, errorMessage: "late" });
          case "cancelled":
            return await turn.t.mutation(internal.chat.streaming.markAssistantReplyCancelled, late);
        }
      };
      await reportLate();

      const charged = await turn.read();
      expect(charged).toMatchObject({ reservedUsd: 0, spentUsd: 0.02, events: [{ costUsd: 0.02, outputTokens: 7 }] });
      expect(charged.events).toHaveLength(1);
      expect(charged.job).toEqual(recovered.job);
      // Only the cost of the message changes.
      expect(charged.message).toEqual({
        ...recovered.message,
        estimatedInputTokens: 9,
        estimatedOutputTokens: 7,
        estimatedCostUsd: 0.02,
      });
      expect(await turn.dailyCents()).toEqual({ user: 2, repository: 2 });

      await reportLate();
      await settleAgain(turn);
      expect(await turn.read()).toEqual(charged);
      expect(await turn.dailyCents()).toEqual({ user: 2, repository: 2 });
    },
  );

  test("is charged once when its action is still answering", async () => {
    const turn = await queueTurn();
    answerAfter(async () => {
      await recoverAsStale(turn);
      expect(await turn.read()).toMatchObject(RELEASED);
    });
    await turn.runAction();
    const state = await turn.read();
    expect(state).toMatchObject({
      message: { status: "failed", estimatedOutputTokens: 10 },
      events: [{ inputTokens: 1_000, outputTokens: 10 }],
      reservedUsd: 0,
    });
    expect(state.events).toHaveLength(1);
    expect(state.spentUsd).toBeCloseTo(state.events[0].costUsd, 10);
  });

  test("stops the model of an action that is still alive, and is charged once", async () => {
    const turn = await queueTurn();
    answerAfter(async (abortSignal) => {
      await recoverAsStale(turn);
      await new Promise((resolve) => abortSignal?.addEventListener("abort", resolve));
    });
    await turn.runAction();
    const state = await turn.read();
    // Estimated from "Done.", because an aborted request reports no usage.
    expect(state.events).toMatchObject([{ outputTokens: 2 }]);
    expect(state.spentUsd).toBeCloseTo(state.events[0].costUsd, 10);
    expect(state).toMatchObject({ message: { status: "failed" }, job: { status: "failed" }, reservedUsd: 0 });
  });

  test("is refunded when its message was deleted while queued and its action never ran", async () => {
    const turn = await queueTurn();
    await turn.t.run(async (ctx) => await ctx.db.delete(turn.args.assistantMessageId));
    await recoverAsStale(turn);
    await expectDeletedReplyRefunded(turn);
  });

  test("is charged when its conversation is deleted before the action reports", async () => {
    const turn = await queueTurn();
    answerAfter(async () => {
      await recoverAsStale(turn);
      await turn.deleteThread();
    });
    await turn.runAction();
    const state = await turn.read();
    expect(state.events).toMatchObject([{ inputTokens: 1_000, outputTokens: 10 }]);
    expect(state.spentUsd).toBeCloseTo(state.events[0].costUsd, 10);
    expect(state.reservedUsd).toBe(0);
  });
});

describe("a reply whose action died is settled by the check scheduled when it was sent", () => {
  const readChecks = async (turn: Turn) =>
    await turn.t.run(async (ctx) => {
      const scheduled = await ctx.db.system.query("_scheduled_functions").take(20);
      return scheduled.filter((entry) => entry.name.includes("settleAbandonedReply"));
    });

  test("the check is scheduled with the reservation, for when the action can no longer be alive", async () => {
    const turn = await queueTurn();
    const checks = await readChecks(turn);
    const { assistantMessageId, jobId } = turn.args;
    expect(checks).toHaveLength(1);
    expect(checks[0].args).toEqual([{ assistantMessageId, jobId }]);
    // Queued until the next sweep after its lease, then run to Convex's limit, then the last lease it renewed.
    const longestLife = CHAT_JOB_LEASE_MS + 5 * 60_000 + 25 * 60_000 + CHAT_JOB_LEASE_MS;
    expect(checks[0].scheduledTime - Date.now()).toBeGreaterThan(longestLife);
  });

  test.each(["thread", "single-turn", "repository"] as const)(
    "never started and deleted (%s): releases the reservation",
    async (deleted) => {
      const turn = await queueTurn({ attachRepository: deleted === "repository" });
      await { "thread": turn.deleteThread, "single-turn": turn.enableSingleTurn, "repository": turn.deleteRepository }[
        deleted
      ]();
      await runScheduledCheck(turn);
      await expectDeletedReplyRefunded(turn);
    },
  );

  test("stopped: keeps the visible text and releases the reservation", async () => {
    const turn = await queueTurn();
    await startReply(turn);
    await streamText(turn, "Visible text.");
    await turn.stop();
    expect((await turn.read()).reservation).toBe("reserved");

    await runScheduledCheck(turn);

    const state = await turn.read();
    expect(state).toMatchObject({
      ...RELEASED,
      message: { status: "cancelled", content: "Visible text.", errorMessage: "Cancelled by user." },
      job: { status: "cancelled" },
      streams: [],
      chunks: [],
    });
    await runScheduledCheck(turn);
    expect(await turn.read()).toEqual(state);
  });

  test("not stopped: fails the reply if the sweep has not", async () => {
    const turn = await queueTurn();
    await startReply(turn);
    await streamText(turn, "Visible text.");
    await turn.t.run(async (ctx) => await ctx.db.patch(turn.args.jobId, { leaseExpiresAt: Date.now() - 1 }));
    await runScheduledCheck(turn);
    expect(await turn.read()).toMatchObject({
      ...RELEASED,
      message: { status: "failed", content: "Visible text." },
      job: { status: "failed" },
    });
  });

  test.each(["thread", "repository"] as const)("its %s was deleted: releases the reservation", async (deleted) => {
    const turn = await queueTurn({ attachRepository: true });
    await startReply(turn);
    await (deleted === "thread" ? turn.deleteThread() : turn.deleteRepository());
    expect((await turn.read()).reservation).toBe("reserved");
    await runScheduledCheck(turn);
    await expectDeletedReplyRefunded(turn);
  });

  test.each([{ stopped: false }, { stopped: true }])(
    "leaves a reply that settled normally alone (stopped: $stopped)",
    async ({ stopped }) => {
      const turn = await queueTurn();
      answerAfter(async () => (stopped ? await turn.stop() : undefined));
      await turn.runAction();
      const settled = await turn.read();
      expect(settled.events).toHaveLength(1);
      await runScheduledCheck(turn);
      expect(await turn.read()).toMatchObject({ ...settled, job: { status: settled.job?.status } });
    },
  );
});

describe("a final settlement that fails", () => {
  /** Runs the reply with an action context whose matching mutations report an error. */
  async function runWithFailingSettlement(
    turn: Turn,
    settlement: string,
    options: { failures: number; committed: boolean },
  ) {
    await startReply(turn);
    let attempts = 0;
    const ctx = {
      runQuery: (ref: FunctionReference<"query">, args: Record<string, unknown>) => turn.t.query(ref, args),
      runMutation: async (ref: FunctionReference<"mutation">, args: Record<string, unknown>) => {
        const fails = getFunctionName(ref) === `chat/streaming:${settlement}` && (attempts += 1) <= options.failures;
        if (fails && !options.committed) {
          throw new Error("Lost connection");
        }
        const result = await turn.t.mutation(ref, args);
        if (fails) {
          throw new Error("Lost connection");
        }
        return result;
      },
    } as unknown as ActionCtx;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let running = true;
      const session = runAssistantReplySession(ctx, turn.args).finally(() => {
        running = false;
      });
      session.catch(() => undefined);
      while (running) {
        await vi.advanceTimersByTimeAsync(100);
      }
      await session;
    } finally {
      vi.useRealTimers();
    }
    return attempts;
  }

  /** Waits for the poll, so the action settles the reply as cancelled itself. */
  async function stopAndAwaitAbort(turn: Turn, abortSignal: AbortSignal | undefined) {
    await turn.stop();
    await new Promise((resolve) => abortSignal?.addEventListener("abort", resolve));
  }

  test.each(
    [
      { settlement: "finalizeAssistantReply", status: "completed", outputTokens: 10 },
      // Estimated from "Done.", because an aborted request reports no usage.
      { settlement: "markAssistantReplyCancelled", status: "cancelled", outputTokens: 2 },
      { settlement: "failAssistantReply", status: "failed", outputTokens: 10 },
    ].flatMap((scenario) => [
      { ...scenario, committed: false },
      { ...scenario, committed: true },
    ]),
  )(
    "is retried without charging or writing twice ($settlement, committed: $committed)",
    async ({ settlement, status, outputTokens, committed }) => {
      const turn = await queueTurn();
      answerAfter(async (abortSignal) =>
        status === "cancelled" ? await stopAndAwaitAbort(turn, abortSignal) : undefined,
      );
      if (status === "failed") {
        // A write in the middle of the reply fails it, while the model still reports its usage.
        const mutation = turn.t.mutation.bind(turn.t);
        vi.spyOn(turn.t, "mutation").mockImplementation((async (
          ref: FunctionReference<"mutation">,
          args: Record<string, unknown>,
        ) => {
          if (getFunctionName(ref) === "chat/streaming:markAssistantFirstContentAt") {
            throw new Error("Lost connection");
          }
          return await mutation(ref, args);
        }) as typeof turn.t.mutation);
      }

      const attempts = await runWithFailingSettlement(turn, settlement, { failures: 2, committed });

      expect(attempts).toBe(3);
      const state = await turn.read();
      expect(state).toMatchObject({
        message: { status, content: "Done." },
        job: { status },
        streams: [],
        events: [{ outputTokens }],
        reservation: "settled",
        reservedUsd: 0,
      });
      expect(state.events).toHaveLength(1);
      expect(state.spentUsd).toBeCloseTo(state.events[0].costUsd, 10);
    },
  );

  test("for good is left to the scheduled check", async () => {
    const turn = await queueTurn();
    answerAfter(async (abortSignal) => await stopAndAwaitAbort(turn, abortSignal));
    await expect(
      runWithFailingSettlement(turn, "markAssistantReplyCancelled", { failures: Infinity, committed: false }),
    ).rejects.toThrow("Lost connection");
    expect((await turn.read()).reservation).toBe("reserved");
    await runScheduledCheck(turn);
    expect(await turn.read()).toMatchObject({ ...RELEASED, message: { status: "cancelled" } });
  });
});
