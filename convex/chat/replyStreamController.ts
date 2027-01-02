"use node";

/**
 * Live stream controller for a single assistant reply.
 *
 * This module owns the implementation-heavy parts of a reply stream:
 * cancellation polling, gateway abort wiring, text / reasoning buffers,
 * `fullStream` event handling, sandbox tool trace persistence, and partial
 * usage recovery. The caller keeps the higher-level session lifecycle:
 * context assembly, model selection, prompt construction, and terminal
 * message mutation selection.
 */

import { stepCountIs, type TextStreamPart, type ToolSet } from "ai";
import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import type { ActionCtx } from "../_generated/server";
import { STREAM_FLUSH_THRESHOLD } from "../lib/constants";
import { LlmRateLimitError, streamViaGateway, type LlmStreamResult } from "../lib/llmGateway";
import { estimateCostUsd } from "../lib/llmPricing";
import type { LlmProvider, NormalizedUsage } from "../lib/llmProvider";
import { emitMetric, logInfo, logWarn } from "../lib/observability";
import type { ReasoningEffort, UserPickableCapability } from "./modelSelection";
import { redact } from "./redaction";
import type { SandboxTooling } from "./replyGrounding";
import {
  countUtf8Bytes,
  extractAuditMetadataFromToolOutput,
  tryRecordSandboxToolCallLogEntry,
} from "./sandboxToolCallLog";

/**
 * Maximum number of LLM steps in a sandbox-mode reply. Each step is one
 * model call — either the model emits text or it emits a tool call (which
 * the loop runs and feeds back as a new turn). 8 steps gives the model
 * room for a `list_dir` → 2-3 `read_file` → final answer pattern with
 * headroom for one corrective retry, and bounds total latency / cost.
 */
const SANDBOX_STEP_BUDGET = 8;

/**
 * Interval for the background poll that watches for owner-initiated
 * cancellation while the reply streams.
 */
const CANCELLATION_POLL_INTERVAL_MS = 1_000;

/** Rough size of one token, for a stopped step the provider never reported on. */
const UTF8_BYTES_PER_TOKEN = 4;

export interface ReplyStreamTelemetry {
  hadTools: boolean;
  toolInvocations: number;
  toolErrors: number;
}

/**
 * Shape consumed by the finalize / fail / cancel mutations and by the
 * session metric. Mirrors the gateway's normalized usage + `finalCostUsd`.
 * Optional everywhere because partial / aborted streams can leave any
 * subset of the fields unresolved.
 */
export type GatewayUsage = {
  inputTokens?: number;
  outputTokens?: number;
  cachedInputTokens?: number;
  reasoningTokens?: number;
  costUsd?: number;
};

export type ReplyStreamOutcome =
  | {
      kind: "completed";
      finalDelta: string;
      usage: GatewayUsage;
    }
  | {
      kind: "cancelled";
      finalDelta?: string;
      reason?: string;
      usage: GatewayUsage;
    }
  | {
      kind: "aborted_orphan";
      usage: GatewayUsage;
    }
  | {
      kind: "failed";
      finalDelta: string;
      errorMessage: string;
      usage: GatewayUsage;
    };

export interface ReplyCancellationState {
  wasCancelled: boolean;
  generationAborted: boolean;
  cancellationReason?: string;
}

interface ReplyStreamControllerArgs {
  assistantMessageId: Id<"messages">;
  jobId: Id<"jobs">;
}

interface ReplyStreamModelChoice {
  provider: LlmProvider;
  modelName: string;
  reasoningEffort: ReasoningEffort | undefined;
  capability: UserPickableCapability;
}

export type ReplyGroundingAudit = {
  ownerTokenIdentifier: string;
  sandboxTooling?: SandboxTooling;
};

interface ConsumeReplyStreamArgs {
  threadId: Id<"threads">;
  groundingAudit: ReplyGroundingAudit;
  modelChoice: ReplyStreamModelChoice;
  systemPrompt: string;
  userPromptText: string;
  sandboxTools?: ToolSet;
}

/**
 * Build the high-cardinality `details` payload shared by both
 * `sandbox_tool_invoked` emit sites.
 */
function buildToolMetricDetails(assistantMessageId: Id<"messages">, jobId: Id<"jobs">, toolCallId: string) {
  return {
    assistantMessageId: String(assistantMessageId),
    jobId: String(jobId),
    toolCallId,
  };
}

export function createReplyStreamController(ctx: ActionCtx, controllerArgs: ReplyStreamControllerArgs) {
  let pendingDelta = "";
  let flushedLength = 0;
  let flushUnconfirmed = false;
  let pendingReasoningDelta = "";
  let stream: LlmStreamResult | undefined;
  let firstContentMarked = false;

  let wasCancelled = false;
  let cancellationReason: string | undefined;
  let generationAborted = false;
  let pollHandle: ReturnType<typeof setTimeout> | undefined;
  let pollingStarted = false;
  let pollingStopped = false;

  // Model usage seen on the stream, for `estimateAbortedUsage`.
  const finishedStepsUsage = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0 };
  let modelStarted = false;
  let stepInProgress = false;
  let stepText = "";

  const telemetry: ReplyStreamTelemetry = {
    hadTools: false,
    toolInvocations: 0,
    toolErrors: 0,
  };

  const flushTextIfNeeded = async () => {
    // Once stopped, the rest stays buffered and is saved with the final settlement.
    if (!wasCancelled && pendingDelta.length >= STREAM_FLUSH_THRESHOLD) {
      flushUnconfirmed = true;
      await ctx.runMutation(internal.chat.streaming.appendAssistantStreamChunk, {
        assistantMessageId: controllerArgs.assistantMessageId,
        jobId: controllerArgs.jobId,
        delta: pendingDelta,
      });
      flushUnconfirmed = false;
      flushedLength += pendingDelta.length;
      pendingDelta = "";
    }
  };

  const flushReasoningIfNeeded = async (options?: { force?: boolean }) => {
    if (pendingReasoningDelta.length === 0) {
      return;
    }
    // Once stopped, write the rest in one go, so a backlog does not delay the settlement.
    if (!options?.force && (wasCancelled || pendingReasoningDelta.length < STREAM_FLUSH_THRESHOLD)) {
      return;
    }
    const delta = pendingReasoningDelta;
    pendingReasoningDelta = "";
    try {
      await ctx.runMutation(internal.chat.streaming.appendAssistantReasoningDelta, {
        assistantMessageId: controllerArgs.assistantMessageId,
        jobId: controllerArgs.jobId,
        delta,
      });
    } catch (err) {
      logWarn("chat", "reasoning_flush_failed", {
        assistantMessageId: controllerArgs.assistantMessageId,
        jobId: controllerArgs.jobId,
        deltaLength: delta.length,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const terminalOutcome = (usage: GatewayUsage): ReplyStreamOutcome | undefined => {
    if (generationAborted) {
      return { kind: "aborted_orphan", usage };
    }
    if (wasCancelled) {
      return {
        kind: "cancelled",
        finalDelta: pendingDelta || undefined,
        reason: cancellationReason,
        usage,
      };
    }
    return undefined;
  };

  const trackModelUsage = (part: TextStreamPart<ToolSet>): void => {
    switch (part.type) {
      case "start-step":
        modelStarted = true;
        stepInProgress = true;
        stepText = "";
        break;
      case "text-delta":
      case "reasoning-delta":
        stepText += part.text;
        break;
      case "finish-step": {
        const { inputTokens, outputTokens, inputTokenDetails } = part.usage;
        stepInProgress = false;
        finishedStepsUsage.inputTokens += inputTokenDetails.noCacheTokens ?? inputTokens ?? 0;
        finishedStepsUsage.outputTokens += outputTokens ?? 0;
        finishedStepsUsage.cachedInputTokens += inputTokenDetails.cacheReadTokens ?? 0;
        finishedStepsUsage.cacheWriteTokens += inputTokenDetails.cacheWriteTokens ?? 0;
        break;
      }
    }
  };

  /**
   * Usage of a reply that was stopped or deleted midway. An abort drops the
   * SDK's totals, so finished steps are summed from what the provider reported,
   * and the step that was cut off is estimated from its prompt and received text, with the whole prompt priced as
   * uncached. Hidden reasoning, tool calls and tool results of that step are not
   * counted, so this can be lower than the real cost.
   */
  const estimateAbortedUsage = (args: ConsumeReplyStreamArgs): GatewayUsage => {
    // Stopped before the provider started responding: nothing was spent.
    if (!modelStarted) {
      return {};
    }
    const usage: NormalizedUsage = { ...finishedStepsUsage };
    if (stepInProgress) {
      const promptBytes = countUtf8Bytes(args.systemPrompt) + countUtf8Bytes(args.userPromptText);
      usage.inputTokens = finishedStepsUsage.inputTokens + Math.ceil(promptBytes / UTF8_BYTES_PER_TOKEN);
      usage.outputTokens = finishedStepsUsage.outputTokens + Math.ceil(countUtf8Bytes(stepText) / UTF8_BYTES_PER_TOKEN);
    }
    return {
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cachedInputTokens: usage.cachedInputTokens,
      costUsd: estimateCostUsd(args.modelChoice.provider, args.modelChoice.modelName, usage),
    };
  };

  const readUsage = async (args: ConsumeReplyStreamArgs): Promise<GatewayUsage> => {
    const reported = await readGatewayUsage(args.modelChoice);
    // After an abort the totals either reject or, once a step has finished,
    // resolve with every field undefined.
    const isReported = reported.inputTokens !== undefined || reported.outputTokens !== undefined;
    const wasAborted = wasCancelled || generationAborted;
    return isReported || !wasAborted ? reported : estimateAbortedUsage(args);
  };

  const readGatewayUsage = async (
    modelChoice: Pick<ReplyStreamModelChoice, "provider" | "modelName">,
  ): Promise<GatewayUsage> => {
    if (!stream) {
      return {};
    }
    try {
      const [usage, costUsd] = await Promise.all([stream.finalUsage, stream.finalCostUsd]);
      return {
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        cachedInputTokens: usage.cachedInputTokens,
        reasoningTokens: usage.reasoningTokens,
        costUsd,
      };
    } catch (error) {
      logWarn("chat", "assistant_reply_usage_unavailable", {
        assistantMessageId: controllerArgs.assistantMessageId,
        jobId: controllerArgs.jobId,
        provider: modelChoice.provider,
        model: modelChoice.modelName,
        error: error instanceof Error ? error.message : String(error),
      });
      return {};
    }
  };

  const checkCancellation = async (): Promise<void> => {
    const status = await ctx.runQuery(internal.chat.streaming.getJobCancellationStatus, {
      jobId: controllerArgs.jobId,
    });
    if (pollingStopped) {
      return;
    }
    if (status.cancelled) {
      wasCancelled = true;
      cancellationReason = "Cancelled by user.";
      stream?.abort();
    } else if (status.jobMissing) {
      generationAborted = true;
      stream?.abort();
    }
  };

  /** For a reply that is already under way: a failed check must not end it, the next poll retries. */
  const tryCheckCancellation = async (): Promise<void> => {
    try {
      await checkCancellation();
    } catch (error) {
      logWarn("chat", "cancellation_poll_failed", {
        assistantMessageId: controllerArgs.assistantMessageId,
        jobId: controllerArgs.jobId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const runPollTick = async (): Promise<void> => {
    if (pollingStopped) {
      return;
    }
    await tryCheckCancellation();
    if (!wasCancelled && !generationAborted) {
      schedulePoll();
    }
  };

  const schedulePoll = (): void => {
    if (pollingStopped) {
      return;
    }
    pollHandle = setTimeout(() => {
      void runPollTick();
    }, CANCELLATION_POLL_INTERVAL_MS);
  };

  const consume = async (args: ConsumeReplyStreamArgs): Promise<ReplyStreamOutcome> => {
    const preStreamTerminal = terminalOutcome({});
    if (preStreamTerminal) {
      return preStreamTerminal;
    }

    telemetry.hadTools = args.sandboxTools !== undefined;

    try {
      stream = await streamViaGateway(
        ctx,
        {
          provider: args.modelChoice.provider,
          modelName: args.modelChoice.modelName,
          ownerTokenIdentifier: args.groundingAudit.ownerTokenIdentifier,
          capability: args.modelChoice.capability,
          feature: "chat",
          threadId: args.threadId,
          messageId: controllerArgs.assistantMessageId,
        },
        {
          system: args.systemPrompt,
          prompt: args.userPromptText,
          tools: args.sandboxTools,
          stopWhen: stepCountIs(SANDBOX_STEP_BUDGET),
          reasoningEffort: args.modelChoice.reasoningEffort,
          prepareStep: async ({ stepNumber }) => {
            // The SDK awaits this right before every model request, so a Stop since
            // the last poll aborts the request unsent. This costs one small query
            // per request. A Stop that commits after the query has read the job
            // still lets the request out; the poll then aborts it.
            if (stepNumber === 0) {
              // Nothing is spent yet, so if the query fails, fail without sending.
              await checkCancellation();
              return undefined;
            }
            await tryCheckCancellation();
            const remaining = SANDBOX_STEP_BUDGET - stepNumber;
            return {
              system: `${args.systemPrompt}\n\n[Tool-budget reminder: you have used ${stepNumber} of ${SANDBOX_STEP_BUDGET} tool steps; ${remaining} remain. If your evidence is already sufficient, write the final answer now instead of taking another tool step.]`,
            };
          },
        },
      );

      if (wasCancelled || generationAborted) {
        stream.abort();
      }

      await consumeGatewayEvents(args);

      if (!generationAborted) {
        await flushReasoningIfNeeded({ force: true });
      }

      const usage = await readUsage(args);
      const terminal = terminalOutcome(usage);
      if (terminal) {
        return terminal;
      }
      return {
        kind: "completed",
        finalDelta: pendingDelta,
        usage,
      };
    } catch (error) {
      if (!generationAborted) {
        try {
          await flushReasoningIfNeeded({ force: true });
        } catch (flushError) {
          logWarn("chat", "reasoning_flush_failed_on_error_path", {
            assistantMessageId: controllerArgs.assistantMessageId,
            jobId: controllerArgs.jobId,
            error: flushError instanceof Error ? flushError.message : String(flushError),
          });
        }
      }

      const usage = await readUsage(args);
      const terminal = terminalOutcome(usage);
      if (terminal) {
        return terminal;
      }
      return {
        kind: "failed",
        finalDelta: pendingDelta,
        errorMessage: formatReplyStreamError(error),
        usage,
      };
    }
  };

  const consumeGatewayEvents = async (args: ConsumeReplyStreamArgs): Promise<void> => {
    if (!stream) {
      return;
    }
    const toolCallMap = new Map<string, { toolName: string; inputSummary: string; startedAt: number }>();

    const savePart = async (part: TextStreamPart<ToolSet>): Promise<void> => {
      switch (part.type) {
        case "text-delta": {
          // Buffer before any await, so a failing write cannot lose this text.
          pendingDelta += part.text;
          if (!firstContentMarked && part.text.length > 0) {
            firstContentMarked = true;
            await ctx.runMutation(internal.chat.streaming.markAssistantFirstContentAt, {
              assistantMessageId: controllerArgs.assistantMessageId,
              jobId: controllerArgs.jobId,
              occurredAt: Date.now(),
            });
          }
          await flushTextIfNeeded();
          break;
        }
        case "tool-call": {
          const occurredAt = Date.now();
          const inputJson = JSON.stringify(part.input ?? {});
          const { redacted: inputSummary } = redact(inputJson);

          toolCallMap.set(part.toolCallId, {
            toolName: part.toolName,
            inputSummary,
            startedAt: occurredAt,
          });
          telemetry.toolInvocations += 1;

          await ctx.runMutation(internal.chat.streaming.appendAssistantToolCallEvent, {
            assistantMessageId: controllerArgs.assistantMessageId,
            jobId: controllerArgs.jobId,
            toolCallId: part.toolCallId,
            type: "start",
            toolName: part.toolName,
            inputSummary,
            occurredAt,
          });

          logInfo("chat", "sandbox_tool_call", {
            assistantMessageId: controllerArgs.assistantMessageId,
            jobId: controllerArgs.jobId,
            toolName: part.toolName,
            toolCallId: part.toolCallId,
          });
          break;
        }
        case "tool-result": {
          const occurredAt = Date.now();
          const toolCall = toolCallMap.get(part.toolCallId);
          const resultJson = JSON.stringify(part.output ?? {});
          const { redacted: outputSummary } = redact(resultJson);

          await ctx.runMutation(internal.chat.streaming.appendAssistantToolCallEvent, {
            assistantMessageId: controllerArgs.assistantMessageId,
            jobId: controllerArgs.jobId,
            toolCallId: part.toolCallId,
            type: "end",
            toolName: toolCall?.toolName ?? part.toolName,
            inputSummary: toolCall?.inputSummary ?? "",
            outputSummary,
            occurredAt,
          });

          const auditMetadata = extractAuditMetadataFromToolOutput(part.output);
          const toolDurationMs = toolCall ? Math.max(0, occurredAt - toolCall.startedAt) : 0;
          const isOk = auditMetadata.errorCode === undefined;
          if (!isOk) {
            telemetry.toolErrors += 1;
          }
          emitMetric("sandbox_tool_invoked", {
            value: toolDurationMs,
            tags: {
              tool: toolCall?.toolName ?? part.toolName,
              ok: isOk,
              error_code: auditMetadata.errorCode,
            },
            details: buildToolMetricDetails(controllerArgs.assistantMessageId, controllerArgs.jobId, part.toolCallId),
          });

          if (args.groundingAudit.sandboxTooling) {
            await tryRecordSandboxToolCallLogEntry(ctx, {
              ownerTokenIdentifier: args.groundingAudit.ownerTokenIdentifier,
              threadId: args.threadId,
              messageId: controllerArgs.assistantMessageId,
              sandboxId: args.groundingAudit.sandboxTooling.sandboxId,
              toolName: toolCall?.toolName ?? part.toolName,
              inputJson: toolCall?.inputSummary ?? "{}",
              outputBytes: countUtf8Bytes(resultJson),
              durationMs: toolDurationMs,
              errorCode: auditMetadata.errorCode,
              redactedFields: auditMetadata.redactedFields,
            });
          }

          logInfo("chat", "sandbox_tool_result", {
            assistantMessageId: controllerArgs.assistantMessageId,
            jobId: controllerArgs.jobId,
            toolName: part.toolName,
            toolCallId: part.toolCallId,
          });
          break;
        }
        case "tool-error": {
          const occurredAt = Date.now();
          const toolCall = toolCallMap.get(part.toolCallId);
          const errorMessage = part.error instanceof Error ? part.error.message : String(part.error);
          const redactedError = redact(`Error: ${errorMessage}`).redacted;

          await ctx.runMutation(internal.chat.streaming.appendAssistantToolCallEvent, {
            assistantMessageId: controllerArgs.assistantMessageId,
            jobId: controllerArgs.jobId,
            toolCallId: part.toolCallId,
            type: "end",
            toolName: toolCall?.toolName ?? part.toolName,
            inputSummary: toolCall?.inputSummary ?? "",
            outputSummary: redactedError,
            errorCode: "tool_error",
            occurredAt,
          });

          telemetry.toolErrors += 1;
          const toolErrorDurationMs = toolCall ? Math.max(0, occurredAt - toolCall.startedAt) : 0;
          emitMetric("sandbox_tool_invoked", {
            value: toolErrorDurationMs,
            tags: {
              tool: toolCall?.toolName ?? part.toolName,
              ok: false,
              error_code: "tool_error",
            },
            details: buildToolMetricDetails(controllerArgs.assistantMessageId, controllerArgs.jobId, part.toolCallId),
          });

          if (args.groundingAudit.sandboxTooling) {
            await tryRecordSandboxToolCallLogEntry(ctx, {
              ownerTokenIdentifier: args.groundingAudit.ownerTokenIdentifier,
              threadId: args.threadId,
              messageId: controllerArgs.assistantMessageId,
              sandboxId: args.groundingAudit.sandboxTooling.sandboxId,
              toolName: toolCall?.toolName ?? part.toolName,
              inputJson: toolCall?.inputSummary ?? "{}",
              outputBytes: 0,
              durationMs: toolErrorDurationMs,
              errorCode: "tool_error",
              redactedFields: [],
            });
          }

          logWarn("chat", "sandbox_tool_error", {
            assistantMessageId: controllerArgs.assistantMessageId,
            jobId: controllerArgs.jobId,
            toolName: part.toolName,
            toolCallId: part.toolCallId,
            error: redactedError,
          });
          break;
        }
        case "reasoning-start": {
          try {
            await ctx.runMutation(internal.chat.streaming.markReasoningStarted, {
              assistantMessageId: controllerArgs.assistantMessageId,
              jobId: controllerArgs.jobId,
              occurredAt: Date.now(),
            });
          } catch (err) {
            logWarn("chat", "reasoning_start_failed", {
              assistantMessageId: controllerArgs.assistantMessageId,
              jobId: controllerArgs.jobId,
              error: err instanceof Error ? err.message : String(err),
            });
          }
          break;
        }
        case "reasoning-delta": {
          pendingReasoningDelta += part.text;
          await flushReasoningIfNeeded();
          break;
        }
        case "reasoning-end": {
          await flushReasoningIfNeeded({ force: true });
          try {
            await ctx.runMutation(internal.chat.streaming.markReasoningEnded, {
              assistantMessageId: controllerArgs.assistantMessageId,
              jobId: controllerArgs.jobId,
              occurredAt: Date.now(),
            });
          } catch (err) {
            logWarn("chat", "reasoning_end_failed", {
              assistantMessageId: controllerArgs.assistantMessageId,
              jobId: controllerArgs.jobId,
              error: err instanceof Error ? err.message : String(err),
            });
          }
          break;
        }
        case "error": {
          const message = part.error instanceof Error ? part.error.message : `Stream error: ${String(part.error)}`;
          throw new Error(message);
        }
        default:
          break;
      }
    };

    for await (const part of stream.fullStream) {
      trackModelUsage(part);
      // The SDK reads ahead while we write, so an aborted stream still delivers
      // what it already received, and then ends. After a Stop that is saved like
      // any other part: finished tools need their result and audit row. After a
      // delete there is nowhere to save it, so only its usage is kept.
      if (generationAborted) {
        continue;
      }
      try {
        await savePart(part);
      } catch (error) {
        if (!wasCancelled && !generationAborted) {
          throw error;
        }
        // The parts still to come carry usage the provider has billed.
        logWarn("chat", "aborted_reply_part_not_saved", {
          assistantMessageId: controllerArgs.assistantMessageId,
          jobId: controllerArgs.jobId,
          partType: part.type,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  };

  return {
    startCancellationPolling: () => {
      if (pollingStarted) {
        return;
      }
      pollingStarted = true;
      schedulePoll();
    },
    stopCancellationPolling: () => {
      pollingStopped = true;
      if (pollHandle) {
        clearTimeout(pollHandle);
        pollHandle = undefined;
      }
    },
    getCancellationState: (): ReplyCancellationState => ({
      wasCancelled,
      generationAborted,
      cancellationReason,
    }),
    getBufferedText: () => pendingDelta,
    /**
     * Confirmed flushed length, only while the last flush is unconfirmed and so
     * may be in both the stream and the buffer; see `joinStreamedText`.
     */
    getFlushedLength: () => (flushUnconfirmed ? flushedLength : undefined),
    getTelemetry: (): ReplyStreamTelemetry => ({ ...telemetry }),
    consume,
  };
}

/**
 * Surface a gateway-level rate-limit denial to the user as a single
 * sentence the chat bubble can render verbatim.
 */
export function formatReplyStreamError(error: unknown): string {
  if (error instanceof LlmRateLimitError) {
    const retrySeconds = Math.max(1, Math.round(error.retryAfterMs / 1000));
    switch (error.code) {
      case "requests_per_minute_exceeded":
        return `Too many recent requests. Please wait about ${retrySeconds}s and try again.`;
      case "concurrency_exceeded":
        return "Too many active replies. Close another conversation or wait for the current ones to finish.";
    }
  }
  return error instanceof Error ? error.message : "Unknown assistant error";
}
