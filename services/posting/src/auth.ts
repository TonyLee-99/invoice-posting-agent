import { createHash, timingSafeEqual } from "node:crypto";

/** Roles, lowest to highest. A role may do everything the roles before it may do. */
export const ROLES = ["clerk", "approver", "controller"] as const;
export type Role = (typeof ROLES)[number];
export interface Principal {
  user: string;
  role: Role;
}

export class AuthError extends Error {
  constructor(readonly status: 401 | 403, message: string) {
    super(message);
  }
}

/** Keys from `IPA_API_KEYS` = "user:role:key,user:role:key". Only key hashes are kept in memory. */
export function parseApiKeys(spec: string, opts: { demoMode?: boolean } = {}): Map<string, Principal> {
  const out = new Map<string, Principal>();
  const demo = new Set<string>(Object.values(DEMO_KEYS));
  for (const part of spec.split(",").map((x) => x.trim()).filter(Boolean)) {
    const [user, role, key] = part.split(":");
    if (!user || !role || !key) throw new Error(`IPA_API_KEYS entry "${user ?? "?"}:..." must be user:role:key`);
    if (!(ROLES as readonly string[]).includes(role)) throw new Error(`IPA_API_KEYS: unknown role "${role}" for ${user}`);
    if (key.length < 24) throw new Error(`IPA_API_KEYS: key for ${user} is shorter than 24 characters`);
    if (demo.has(key) && !opts.demoMode) throw new Error(`IPA_API_KEYS: ${user} uses a published demo key; set IPA_DEMO_MODE=1 for the local demo or generate a real key`);
    out.set(hashKey(key), { user, role: role as Role });
  }
  return out;
}

/** Fixed, public keys for the local demo only (IPA_DEMO_MODE=1). Never accepted outside demo mode. */
export const DEMO_KEYS = {
  clerk: "demo-only-clerk-key-ana-000000",
  approver: "demo-only-approver-key-maria-0",
  controller: "demo-only-controller-key-lee-0",
} as const;
export const DEMO_PRINCIPALS: Record<keyof typeof DEMO_KEYS, string> = { clerk: "ana.clerk", approver: "maria.ap", controller: "lee.controller" };

export function demoKeys(): Map<string, Principal> {
  return parseApiKeys((Object.keys(DEMO_KEYS) as (keyof typeof DEMO_KEYS)[]).map((r) => `${DEMO_PRINCIPALS[r]}:${r}:${DEMO_KEYS[r]}`).join(","), { demoMode: true });
}

export function hashKey(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

/** Resolve `Authorization: Bearer <key>` to a principal, comparing hashes in constant time. */
export function authenticate(keys: Map<string, Principal>, header: string | undefined): Principal {
  const m = /^Bearer\s+(\S+)$/i.exec(header ?? "");
  if (!m) throw new AuthError(401, "missing bearer token");
  const h = Buffer.from(hashKey(m[1]!), "hex");
  for (const [k, p] of keys) if (timingSafeEqual(Buffer.from(k, "hex"), h)) return p;
  throw new AuthError(401, "unknown token");
}

export function requireRole(p: Principal, role: Role): void {
  if (ROLES.indexOf(p.role) < ROLES.indexOf(role)) throw new AuthError(403, `${p.user} (${p.role}) may not do this; needs ${role}`);
}
