import { z } from "zod";
import type { Principal } from "./auth.ts";
import { demoKeys, parseApiKeys } from "./auth.ts";

/** Environment of the API process, validated at boot: a bad value stops start-up with a message, not a 500 later. */
export const ApiEnv = z.object({
  DATABASE_URL: z.string().regex(/^postgres(ql)?:\/\//, "must be a postgres:// URL"),
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  HOST: z.string().default("127.0.0.1"),
  IPA_DEMO_MODE: z.enum(["0", "1"]).default("0"),
  IPA_API_KEYS: z.string().optional(),
  IPA_CORS_ORIGINS: z.string().default(""),
  IPA_REALM_ID: z.string().min(1).optional(),
  IPA_LLM_BACKEND: z.enum(["replay", "claude-cli", "anthropic"]).default("replay"),
  IPA_MODEL: z.string().default("claude-haiku-5-5"),
  IPA_TRACE_FILE: z.string().optional(),
  IPA_MIGRATE_ON_START: z.enum(["0", "1"]).default("1"),
  QBO_REALM_ID: z.string().optional(),
}).superRefine((e, ctx) => {
  if (e.IPA_DEMO_MODE !== "1" && !e.IPA_API_KEYS) ctx.addIssue({ code: "custom", path: ["IPA_API_KEYS"], message: "required unless IPA_DEMO_MODE=1 (format user:role:key,...)" });
  for (const o of e.IPA_CORS_ORIGINS.split(",").map((x) => x.trim()).filter(Boolean)) {
    if (!/^https?:\/\/[^/]+$/.test(o)) ctx.addIssue({ code: "custom", path: ["IPA_CORS_ORIGINS"], message: `"${o}" is not an origin (scheme://host[:port])` });
  }
});
export type ApiEnv = z.infer<typeof ApiEnv>;

export function loadApiEnv(env: NodeJS.ProcessEnv = process.env): { cfg: ApiEnv; keys: Map<string, Principal>; corsOrigins: string[] } {
  const r = ApiEnv.safeParse(env);
  if (!r.success) throw new Error(`invalid configuration:\n${r.error.issues.map((i) => `  ${i.path.join(".")}: ${i.message}`).join("\n")}`);
  const cfg = r.data;
  const demo = cfg.IPA_DEMO_MODE === "1";
  const keys = cfg.IPA_API_KEYS ? parseApiKeys(cfg.IPA_API_KEYS, { demoMode: demo }) : demoKeys();
  return { cfg, keys, corsOrigins: cfg.IPA_CORS_ORIGINS.split(",").map((x) => x.trim()).filter(Boolean) };
}
