import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { getDb } from "../../db/connection";
import { requireAdmin } from "./auth/middleware";
import {
  encryptSecret,
  getAssistantRuntimeConfig,
  getAssistantSettingsForAdmin,
} from "./app-settings.server";

export type AiTestResult =
  | "ok"
  | "not_configured"
  | "key_unreadable"
  | "bad_key"
  | "no_credit"
  | "blocked"
  | "bad_model"
  | "rate_limited"
  | "unreachable"
  | "failed";

const REASON_BY_STATUS: Record<number, AiTestResult> = {
  400: "bad_model",
  401: "bad_key",
  402: "no_credit",
  403: "blocked",
  404: "bad_model",
  429: "rate_limited",
};

export const getAdminAiSettings = createServerFn({ method: "GET" })
  .middleware([requireAdmin])
  .handler(async () => getAssistantSettingsForAdmin());

export const saveAdminAiSettings = createServerFn({ method: "POST" })
  .middleware([requireAdmin])
  .validator((input) => z.object({
    apiKey: z.string().trim().max(500).optional(),
    model: z.string().trim().min(1).max(200),
    enabled: z.boolean(),
    clearKey: z.boolean().optional(),
  }).parse(input))
  .handler(async ({ data, context }) => {
    const sql = getDb();
    const apiKey = data.apiKey?.trim();
    const encrypted = apiKey ? encryptSecret(apiKey) : null;
    await sql`
      UPDATE assistant_settings SET
        model = ${data.model},
        is_enabled = ${data.enabled},
        api_key_encrypted = CASE
          WHEN ${data.clearKey === true} THEN NULL
          WHEN ${!!encrypted} THEN ${encrypted}
          ELSE api_key_encrypted
        END,
        api_key_last_four = CASE
          WHEN ${data.clearKey === true} THEN NULL
          WHEN ${!!apiKey} THEN ${apiKey ? apiKey.slice(-4) : null}
          ELSE api_key_last_four
        END,
        updated_by = ${context.user.id},
        updated_at = now()
      WHERE id = true
    `;
    return getAssistantSettingsForAdmin();
  });

/**
 * Sends one tiny prompt through the same path the public assistant uses and
 * says why it failed. Visitors only ever see a generic apology, so without
 * this a bad key, an empty balance and an unreachable provider look alike.
 */
export const testAdminAiSettings = createServerFn({ method: "POST" })
  .middleware([requireAdmin])
  .handler(async (): Promise<{ result: AiTestResult }> => {
    const config = await getAssistantRuntimeConfig();
    if (!config.apiKey && !process.env.OPENAI_API_KEY) {
      const saved = await getAssistantSettingsForAdmin();
      // Saved and switched on, yet no usable key: it was encrypted with a
      // SETTINGS_ENCRYPTION_KEY / DATABASE_URL that has since changed.
      return { result: saved.databaseConfigured && saved.enabled ? "key_unreadable" : "not_configured" };
    }
    try {
      const { askOpenRouter } = await import("./assistant-ai.server");
      await askOpenRouter("Reply with the single word OK.", [], "ping", 16);
      return { result: "ok" };
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      const status = Number(/failed: (\d{3})/.exec(text)?.[1]);
      if (status) return { result: REASON_BY_STATUS[status] ?? "failed" };
      const noAnswer =
        error instanceof Error &&
        (error.name === "TimeoutError" || error.name === "AbortError" || /fetch failed/i.test(text));
      return { result: noAnswer ? "unreachable" : "failed" };
    }
  });
