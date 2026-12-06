import { z } from "zod";

export const DRAFT_SYSTEM = `You help an accounts-payable clerk. You get the invoice header and the deterministic match findings (JSON).
Write (1) "explanation": 2-3 plain-English sentences for the clerk on why the invoice was held and what to check, and
(2) a short, polite vendor email asking for a corrected invoice or confirmation. Use ONLY numbers that appear in the input. Do not decide anything; do not promise payment.
Return ONLY JSON: {"explanation": string, "email_subject": string, "email_body": string}.`;

/** Shape of the advisory explanation + vendor email the model drafts for a held invoice. */
export const Draft = z.object({ explanation: z.string().min(1), email_subject: z.string(), email_body: z.string() });
export type Draft = z.infer<typeof Draft>;

const normNum = (s: string) => {
  const n = Number(s.replace(/,/g, ""));
  return Number.isFinite(n) ? String(Math.round(n * 100) / 100) : s;
};

/**
 * Numbers in the draft that do not appear in the model's input. Dates may be reworded, so their parts count as given;
 * numbered-list markers ("1. ") are not quantities. A numeric-presence check, not a semantic one.
 */
export function ungroundedNumbers(draft: Draft, input: unknown): string[] {
  const allowed = new Set((JSON.stringify(input).match(/\d+(?:\.\d+)?/g) ?? []).map(normNum));
  const prose = `${draft.explanation} ${draft.email_subject} ${draft.email_body}`.replace(/(^|\n)\s*\d+[.)]\s/g, "$1");
  const used = (prose.match(/\d+(?:[.,]\d+)*/g) ?? []).map((x) => normNum(x.replace(/,(?=\d{3})/g, "")));
  return used.filter((x) => !allowed.has(x));
}
