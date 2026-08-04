// src/llm.ts
import { uuidv7 } from "@earendil-works/pi-ai";
import { complete, getModel } from "@earendil-works/pi-ai/compat";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export async function callSummaryLLM(
  ctx: ExtensionContext,
  configuredModel: string,
  prompt: string,
): Promise<{ request: string; investigated: string; learned: string; completed: string; nextSteps: string }> {
  // Resolve model: configured override, else current session model
  let model = configuredModel ? getModel(configuredModel.split("/")[0], configuredModel.split("/")[1]) : undefined;
  if (!model && ctx.model) model = ctx.model;
  if (!model) throw new Error("no model available for summarization");

  const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
  if (!auth.ok || !auth.apiKey) throw new Error("no API key for summarization model");

  const response = await complete(
    model,
    {
      messages: [
        {
          role: "user",
          content: [{ type: "text", text: prompt }],
          timestamp: Date.now(),
        },
      ],
    },
    {
      apiKey: auth.apiKey,
      headers: auth.headers,
      env: auth.env,
      reasoningEffort: "low",
      cacheRetention: "none",
      sessionId: uuidv7(),
    },
  );

  const text = response.content
    .filter((c): c is { type: "text"; text: string } => c.type === "text")
    .map((c) => c.text)
    .join("\n");
  return parseSummary(text);
}

export function parseSummary(text: string): { request: string; investigated: string; learned: string; completed: string; nextSteps: string } {
  const empty = { request: "", investigated: "", learned: "", completed: "", nextSteps: "" };
  const jsonMatch = text.match(/\{[\s\S]*\}/);
  if (!jsonMatch) return empty;
  try {
    const obj = JSON.parse(jsonMatch[0]) as Record<string, unknown>;
    const str = (v: unknown): string => (typeof v === "string" ? v : "");
    return {
      request: str(obj.request),
      investigated: str(obj.investigated),
      learned: str(obj.learned),
      completed: str(obj.completed),
      nextSteps: str(obj.next_steps),
    };
  } catch {
    return empty;
  }
}
