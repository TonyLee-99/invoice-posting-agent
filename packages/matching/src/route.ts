import type { ScalarField } from "@ipa/domain";
import { CRITICAL_FIELDS, fromMinor } from "@ipa/domain";
import type { Discrepancy, MatchResult } from "./match.ts";

export type Decision = "AUTO_APPROVE" | "NEEDS_REVIEW" | "REJECT";

export interface RoutingPolicy {
  version: string;
  /** Routing confidence (heuristic, packages/extract/src/fields.ts) every critical field must reach for auto-approval. */
  minFieldConfidence: number;
  /**
   * Auto-approval cap in minor units of `capCurrency` (default USD). Invoices in another currency are converted with
   * the reference rate table; without a rate they are not auto-approved. Larger invoices always get a human.
   */
  autoApproveCapMinor: number;
  capCurrency?: string;
  /** Kill switch / shadow mode: when false nothing is auto-approved (ROLLOUT phase 0). */
  autoApproveEnabled: boolean;
}

export const DEFAULT_ROUTING_POLICY: RoutingPolicy = {
  version: "route-2026-11-11",
  minFieldConfidence: 0.9,
  autoApproveCapMinor: 1_000_000,
  autoApproveEnabled: true,
};

export interface RouteInput {
  match: MatchResult;
  totalMinor: number | null;
  /** Heuristic routing confidence per field; null when extraction failed or the invoice was keyed by a person. */
  confidence: Partial<Record<ScalarField, number>> | null;
  /** Human-edited invoices were checked by a person; confidence gating does not apply to them. */
  humanVerified?: boolean;
  /** Invoice currency. When given, the cap is applied in the policy's cap currency. */
  currency?: string | null;
  /** Reference rates, key "USD/NAD" = NAD per 1 USD (same table as the matcher's FX check). */
  fxRates?: Record<string, number>;
}

export interface RouteResult {
  decision: Decision;
  reasons: Discrepancy[];
  policyVersion: string;
}

/**
 * Policy lives in code, not in the model. Safe default: anything not explicitly clean goes to a person.
 * REJECT is reserved for cases where posting would be wrong regardless of review (duplicates, non-invoices).
 */
export function route(input: RouteInput, policy: RoutingPolicy = DEFAULT_ROUTING_POLICY): RouteResult {
  const reasons = [...input.match.discrepancies];
  if (reasons.some((r) => r.severity === "block")) return { decision: "REJECT", reasons, policyVersion: policy.version };
  if (!input.humanVerified) {
    if (!input.confidence) {
      reasons.push({ code: "low_confidence", severity: "review", message: "No field confidence available (extraction failed or incomplete).", facts: {} });
    } else {
      for (const f of CRITICAL_FIELDS) {
        const c = input.confidence[f];
        if (c === undefined || c < policy.minFieldConfidence) {
          reasons.push({ code: "low_confidence", severity: "review", message: `Low confidence in ${f} (${c === undefined ? "n/a" : c.toFixed(2)} < ${policy.minFieldConfidence}).`, facts: { field: f, confidence: c ?? null, threshold: policy.minFieldConfidence } });
        }
      }
    }
  }
  if (input.totalMinor !== null) {
    const capCcy = policy.capCurrency ?? "USD";
    const capMajor = fromMinor(policy.autoApproveCapMinor, capCcy);
    if (input.currency === undefined || input.currency === null || input.currency === capCcy) {
      if (Math.abs(input.totalMinor) > policy.autoApproveCapMinor) {
        reasons.push({ code: "amount_over_cap", severity: "review", message: `Total ${fromMinor(input.totalMinor, capCcy)} is above the auto-approval cap ${capMajor}.`, facts: { total: fromMinor(input.totalMinor, capCcy), cap: capMajor } });
      }
    } else {
      const rate = input.fxRates?.[`${capCcy}/${input.currency}`];
      const totalMajor = fromMinor(Math.abs(input.totalMinor), input.currency);
      if (!rate) {
        reasons.push({ code: "amount_over_cap", severity: "review", message: `The cap is in ${capCcy} and there is no reference rate for ${input.currency}, so the total ${totalMajor} ${input.currency} cannot be checked against it.`, facts: { total: totalMajor, currency: input.currency, cap: capMajor, capCurrency: capCcy } });
      } else if (totalMajor / rate > capMajor) {
        reasons.push({ code: "amount_over_cap", severity: "review", message: `Total ${totalMajor} ${input.currency} (about ${Math.round(totalMajor / rate)} ${capCcy}) is above the auto-approval cap ${capMajor} ${capCcy}.`, facts: { total: totalMajor, currency: input.currency, totalInCapCurrency: Math.round(totalMajor / rate), cap: capMajor, capCurrency: capCcy } });
      }
    }
  }
  const needsReview = reasons.some((r) => r.severity === "review") || !policy.autoApproveEnabled;
  return { decision: needsReview ? "NEEDS_REVIEW" : "AUTO_APPROVE", reasons, policyVersion: policy.version };
}
