// src/llm.ts
import { uuidv7 } from "@earendil-works/pi-ai";
import { complete, getModel } from "@earendil-works/pi-ai/compat";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export interface SummaryResult {
  request: string;
  investigated: string;
  learned: string;
  completed: string;
  nextSteps: string;
  worthSaving: boolean;
  skipReason: string;
}

async function callLLMText(ctx: ExtensionContext, configuredModel: string, prompt: string): Promise<string> {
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
  return response.content
    .filter((c): c is { type: "text"; text: string } => c.type === "text")
    .map((c) => c.text)
    .join("\n");
}

export function extractJSON(text: string): unknown {
  const jsonMatch = text.match(/\{[\s\S]*\}/);
  if (!jsonMatch) throw new Error("no JSON in LLM response");
  return JSON.parse(jsonMatch[0]);
}

export function callLLMJSON(ctx: ExtensionContext, configuredModel: string, prompt: string): Promise<unknown> {
  return callLLMText(ctx, configuredModel, prompt).then(extractJSON);
}

export async function callSummaryLLM(ctx: ExtensionContext, configuredModel: string, prompt: string): Promise<SummaryResult> {
  return parseSummary(await callLLMText(ctx, configuredModel, prompt));
}

export function parseSummary(text: string): SummaryResult {
  const empty: SummaryResult = { request: "", investigated: "", learned: "", completed: "", nextSteps: "", worthSaving: true, skipReason: "" };
  try {
    const obj = extractJSON(text) as Record<string, unknown>;
    const str = (v: unknown): string => (typeof v === "string" ? v : "");
    return {
      request: str(obj.request),
      investigated: str(obj.investigated),
      learned: str(obj.learned),
      completed: str(obj.completed),
      nextSteps: str(obj.next_steps),
      // Conservative: if the model did not say "skip", save.
      worthSaving: typeof obj.worth_saving === "boolean" ? obj.worth_saving : true,
      skipReason: str(obj.skip_reason),
    };
  } catch {
    return empty;
  }
}
