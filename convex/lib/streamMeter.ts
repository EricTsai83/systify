import { type LanguageModelMiddleware, type ToolSet, wrapLanguageModel } from "ai";
import type { NormalizedUsage } from "./llmProvider";

type MeteredModel = ReturnType<typeof wrapLanguageModel>;
type StreamPart =
  Awaited<ReturnType<NonNullable<LanguageModelMiddleware["wrapStream"]>>>["stream"] extends ReadableStream<infer Part>
    ? Part
    : never;

/** What a streamed call has used so far, straight from the provider. */
export interface PartialStreamUsage {
  /** Reported usage of the requests that finished. Undefined when none has. */
  finished?: NormalizedUsage;
  /** Text and reasoning received from the request still open or cut off, if it started answering. */
  openRequestText?: string;
}

/**
 * Record what each request of a streamed call uses, as the provider reports it.
 *
 * The AI SDK cannot be relied on for this once a stream ends early: an abort or a
 * failure drops its totals, and it holds back a finished request's usage until
 * every tool that request called has returned.
 */
export function meterModel(model: Parameters<typeof wrapLanguageModel>[0]["model"]) {
  let finished: NormalizedUsage | undefined;
  let openRequestText: string | undefined;
  let connectionBroke = false;

  const record = (part: StreamPart): void => {
    if (part.type === "stream-start") {
      return;
    }
    if (part.type === "finish") {
      const { inputTokens, outputTokens } = part.usage;
      // A failed response can finish without usage. That is not a report of zero.
      if (inputTokens.total === undefined && outputTokens.total === undefined) {
        return;
      }
      finished = {
        inputTokens: (finished?.inputTokens ?? 0) + (inputTokens.noCache ?? inputTokens.total ?? 0),
        outputTokens: (finished?.outputTokens ?? 0) + (outputTokens.total ?? 0),
        cachedInputTokens: (finished?.cachedInputTokens ?? 0) + (inputTokens.cacheRead ?? 0),
        cacheWriteTokens: (finished?.cacheWriteTokens ?? 0) + (inputTokens.cacheWrite ?? 0),
      };
      openRequestText = undefined;
      return;
    }
    openRequestText ??= "";
    if (part.type === "text-delta" || part.type === "reasoning-delta") {
      openRequestText += part.delta;
    }
  };

  const meteredModel: MeteredModel = wrapLanguageModel({
    model,
    middleware: {
      specificationVersion: "v3",
      wrapStream: async ({ doStream }) => {
        const result = await doStream();
        const reader = result.stream.getReader();
        const source = {
          async pull(controller) {
            try {
              const { done, value } = await reader.read();
              if (done) {
                controller.close();
                return;
              }
              record(value);
              controller.enqueue(value);
            } catch (error) {
              connectionBroke = true;
              controller.error(error);
            }
          },
          cancel: (reason) => reader.cancel(reason),
        } satisfies UnderlyingDefaultSource<StreamPart>;
        // No read-ahead: an error discards parts that are still queued here.
        const stream = new ReadableStream<StreamPart>(source, { highWaterMark: 0 });
        return { ...result, stream };
      },
    },
  });

  return {
    model: meteredModel,
    usage: (): PartialStreamUsage => ({ finished, openRequestText }),
    /**
     * Keep a tool from returning once the request that called it broke off. The AI
     * SDK has closed that step's results by then, and a second late result throws
     * where nothing can catch it, which Convex treats as a crashed action.
     */
    guardTools: (tools: ToolSet): ToolSet =>
      Object.fromEntries(
        Object.entries(tools).map(([name, tool]) => {
          const { execute } = tool;
          if (!execute) {
            return [name, tool];
          }
          const guarded: typeof execute = async (input, options) => {
            try {
              return await execute(input, options);
            } finally {
              if (connectionBroke) {
                await new Promise<never>(() => {});
              }
            }
          };
          return [name, { ...tool, execute: guarded }];
        }),
      ) as ToolSet,
  };
}
