import { MockLanguageModelV3, simulateReadableStream } from "ai/test";
import { describe, expect, test } from "vitest";
import { meterModel } from "./streamMeter";

describe("meterModel", () => {
  test.each([
    {
      name: "a reported request is finished",
      usage: {
        inputTokens: { total: 1000, noCache: 300, cacheRead: 600, cacheWrite: 100 },
        outputTokens: { total: 50, text: 50, reasoning: undefined },
      },
      expected: {
        finished: { inputTokens: 300, outputTokens: 50, cachedInputTokens: 600, cacheWriteTokens: 100 },
        openRequestText: undefined,
      },
    },
    {
      name: "a finish without usage is not a report of zero",
      usage: {
        inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
        outputTokens: { total: undefined, text: undefined, reasoning: undefined },
      },
      expected: { finished: undefined, openRequestText: "Hello" },
    },
  ])("$name", async ({ usage, expected }) => {
    const meter = meterModel(
      new MockLanguageModelV3({
        doStream: async () => ({
          stream: simulateReadableStream({
            chunks: [
              { type: "stream-start", warnings: [] },
              { type: "text-start", id: "1" },
              { type: "text-delta", id: "1", delta: "Hello" },
              { type: "text-end", id: "1" },
              { type: "finish", finishReason: { unified: "stop", raw: undefined }, usage },
            ],
          }),
        }),
      }),
    );
    const { stream } = await meter.model.doStream({ prompt: [] });
    expect(meter.usage()).toEqual({ finished: undefined, openRequestText: undefined });
    await stream.pipeTo(new WritableStream());
    expect(meter.usage()).toEqual(expected);
  });

  test("parts sent after a request reported its usage do not reopen it", async () => {
    const meter = meterModel(
      new MockLanguageModelV3({
        doStream: async () => ({
          stream: simulateReadableStream({
            chunks: [
              {
                type: "finish",
                finishReason: { unified: "stop", raw: undefined },
                usage: {
                  inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
                  outputTokens: { total: 5, text: 5, reasoning: undefined },
                },
              },
              // Anthropic can send an error after the message ended.
              { type: "error", error: new Error("Overloaded") },
            ],
          }),
        }),
      }),
    );
    for (const requests of [1, 2]) {
      const { stream } = await meter.model.doStream({ prompt: [] });
      await stream.pipeTo(new WritableStream());
      expect(meter.usage()).toMatchObject({
        finished: { inputTokens: 10 * requests, outputTokens: 5 * requests },
        openRequestText: undefined,
      });
    }
  });
});
