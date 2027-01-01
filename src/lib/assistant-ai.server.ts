import { getAssistantRuntimeConfig } from "./app-settings.server";

// Server-only. Powers the smart assistant.
//
// Two providers, in order:
//   1. OpenAI direct (OPENAI_API_KEY/OPENAI_MODEL) — used when the operator
//      has set a raw OpenAI key (sk-... — NOT an OpenRouter key, which is a
//      different service/format despite the similarly-shaped token).
//   2. OpenRouter (admin panel key, or OPENROUTER_API_KEY/OPENROUTER_MODEL) —
//      used when the operator has configured their own key.
//
// If none is available we throw AI_NOT_CONFIGURED instead of pretending to
// answer — same "fail loud, no silent fallback" convention as
// src/lib/sms/send-sms.server.ts.
type ChatTurn = { role: "user" | "assistant"; content: string };

// Upper bound on one model call, so a stalled provider fails the request
// instead of tying up a server worker until the client gives up.
const AI_TIMEOUT_MS = 45_000;

const OPENAI_DEFAULT_MODEL = "gpt-4o-mini";

// Any OpenAI-compatible service can stand in for OpenRouter when the host
// cannot reach it (set to that service's base URL, without /chat/completions).
const OPENROUTER_DEFAULT_BASE_URL = "https://openrouter.ai/api/v1";

function buildMessages(systemPrompt: string, history: ChatTurn[], question: string) {
  return [
    { role: "system", content: systemPrompt },
    ...history,
    { role: "user", content: question },
  ];
}

function pickContent(json: any): string {
  const text = json?.choices?.[0]?.message?.content;
  if (!text || typeof text !== "string") throw new Error("AI provider returned no content");
  return text;
}

async function askOpenAiWith(
  apiKey: string,
  model: string,
  systemPrompt: string,
  history: ChatTurn[],
  question: string,
  maxTokens: number,
): Promise<string> {
  const res = await fetch("https://api.openai.com/v1/chat/completions", {
    signal: AbortSignal.timeout(AI_TIMEOUT_MS),
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      messages: buildMessages(systemPrompt, history, question),
      temperature: 0.4,
      max_tokens: maxTokens,
    }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    console.error(`[assistant] OpenAI ${res.status}: ${body.slice(0, 500)}`);
    if (res.status === 429) throw new Error("RATE_LIMITED");
    throw new Error(`OpenAI request failed: ${res.status}`);
  }
  return pickContent(await res.json());
}

async function askOpenRouterWith(
  apiKey: string,
  model: string,
  systemPrompt: string,
  history: ChatTurn[],
  question: string,
  maxTokens: number,
): Promise<string> {
  const baseUrl = (process.env.OPENROUTER_BASE_URL || OPENROUTER_DEFAULT_BASE_URL).replace(/\/+$/, "");
  const res = await fetch(`${baseUrl}/chat/completions`, {
    signal: AbortSignal.timeout(AI_TIMEOUT_MS),
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${apiKey}`,
      "HTTP-Referer": "https://parkfava.ir",
      "X-Title": "ICT PARK Assistant",
    },
    body: JSON.stringify({
      model,
      messages: buildMessages(systemPrompt, history, question),
      temperature: 0.4,
      // Was 600 — too tight for a structured, multi-company answer (a
      // separate paragraph per match plus products/founders/contact easily
      // exceeds that before the model finishes, cutting answers off mid-list).
      max_tokens: maxTokens,
    }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    console.error(`[assistant] OpenRouter ${res.status}: ${body.slice(0, 500)}`);
    throw new Error(`OpenRouter request failed: ${res.status}`);
  }
  return pickContent(await res.json());
}

/**
 * Kept as the single entry point used by src/lib/assistant.functions.ts.
 * `maxTokens` defaults to the assistant's own cap (1200, tuned for a chat
 * answer) — pass a higher value for callers generating longer structured
 * output, e.g. the translation-backfill script batching a whole company's
 * fields into one response.
 */
export async function askOpenRouter(
  systemPrompt: string,
  history: ChatTurn[],
  question: string,
  maxTokens = 1200,
): Promise<string> {
  // A directly-set OpenAI key wins first — it's an explicit operator choice
  // set outside the admin panel (env var), same trust level as the
  // OpenRouter env-var fallback below, just checked first since setting it
  // is the more deliberate of the two env-only paths.
  let lastError: unknown = null;
  const openAiKey = process.env.OPENAI_API_KEY;
  if (openAiKey) {
    try {
      return await askOpenAiWith(
        openAiKey,
        process.env.OPENAI_MODEL || OPENAI_DEFAULT_MODEL,
        systemPrompt,
        history,
        question,
        maxTokens,
      );
    } catch (error) {
      console.error("[assistant] OpenAI failed, trying OpenRouter", error);
      lastError = error;
    }
  }

  // Operator-configured OpenRouter key (admin panel, or env var fallback).
  const openRouter = await getAssistantRuntimeConfig().catch(() => ({
    apiKey: null as string | null,
    model: "openai/gpt-4o-mini",
  }));
  if (openRouter.apiKey) {
    try {
      return await askOpenRouterWith(
        openRouter.apiKey,
        openRouter.model,
        systemPrompt,
        history,
        question,
        maxTokens,
      );
    } catch (error) {
      console.error("[assistant] OpenRouter failed", error);
      lastError = error;
    }
  }

  // A configured provider that failed reports its own error; no provider at
  // all is a configuration problem.
  if (lastError) throw lastError;
  throw new Error("AI_NOT_CONFIGURED");
}
