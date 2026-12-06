import type { InvoiceFields, LlmExtraction, ScalarField } from "@ipa/domain";
import { SCALAR_FIELDS, convertMinor, parseAmount, parseDate, rescaleMinor, toMinor } from "@ipa/domain";

/** Extraction -> canonical posting fields (integer minor units). Credit-note magnitudes stay positive. */
export function toFields(e: LlmExtraction): InvoiceFields {
  const cur = e.currency.value ?? "USD";
  const m = (v: number | null) => (v === null ? null : toMinor(Math.abs(v), cur));
  return {
    vendorName: e.vendor_name.value,
    vendorTaxId: e.vendor_tax_id.value,
    invoiceNumber: e.invoice_number.value,
    poNumber: e.po_number.value,
    invoiceDate: e.invoice_date.value,
    dueDate: e.due_date.value,
    currency: e.currency.value,
    documentType: e.document_type.value ?? "invoice",
    subtotalMinor: m(e.subtotal.value),
    taxMinor: m(e.tax.value),
    freightMinor: m(e.freight.value),
    totalMinor: m(e.total.value),
    lines: e.lines.map((l) => ({ description: l.description, quantity: l.quantity, unitPrice: l.unit_price, amountMinor: toMinor(l.amount, cur) })),
  };
}

/**
 * Deterministic FX detection from the parsed text (the model is not trusted with rates): a printed
 * "1 USD = 18.3920 NAD" style rate whose target is the payable currency. The line currency is taken from the rate
 * only when the extracted line amounts add up to the subtotal *after* conversion, not before.
 */
export function applyStatedFx(f: InvoiceFields, text: string): InvoiceFields {
  const m = text.match(/1\s*([A-Z]{3})\s*=\s*([0-9]+(?:[.,][0-9]+)?)\s*([A-Z]{3})/);
  if (!m || !f.currency || f.subtotalMinor === null || !f.lines.length) return f;
  const [, from, rateText, to] = m;
  const rate = Number(rateText!.replace(",", "."));
  if (to !== f.currency || from === to || !(rate > 0)) return f;
  const lineSum = f.lines.reduce((s, l) => s + l.amountMinor, 0);
  const close = (a: number, b: number) => Math.abs(a - b) <= Math.max(2, Math.abs(b) * 0.005);
  const withRate = { ...f, fxBase: from!, exchangeRate: rate };
  if (close(lineSum, f.subtotalMinor)) return { ...withRate, lineCurrency: f.currency }; // lines in the payable currency
  // toFields read the line amounts with the payable currency's exponent; in `from` they need its own (JPY 0, BHD 3).
  const linesFrom = f.lines.map((l) => ({ ...l, amountMinor: rescaleMinor(l.amountMinor, f.currency!, from!) }));
  const convertedSum = linesFrom.reduce((s, l) => s + convertMinor(l.amountMinor, from!, f.currency!, rate), 0);
  if (close(convertedSum, f.subtotalMinor)) return { ...withRate, lineCurrency: from!, lines: linesFrom };
  return withRate; // rate recorded; the lines do not add up either way, which the matcher reports
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

/** Is the value literally supported by the source text (after normalization)? */
export function grounded(field: ScalarField, value: unknown, text: string): boolean {
  if (value === null || value === undefined) return true; // "absent" claims are not checkable this way
  if (field === "document_type" || field === "currency") return true;
  if (typeof value === "number") {
    const target = Math.round(Math.abs(value) * 100);
    const found = text.match(/\d[\d ., ']*\d/g) ?? [];
    return found.some((t) => {
      const a = parseAmount(t);
      return a !== null && Math.round(Math.abs(a) * 100) === target;
    });
  }
  if (field === "invoice_date" || field === "due_date") {
    const tokens = text.match(/\d{1,4}[-/. ]\d{1,2}[-/. ]\d{2,4}|\d{1,2}\s+[A-Za-z]{3,9}\.?,?\s+\d{2,4}|[A-Za-z]{3,9}\.?\s+\d{1,2},?\s+\d{2,4}/g) ?? [];
    return tokens.some((t) => parseDate(t, false) === value || parseDate(t, true) === value);
  }
  return norm(text).includes(norm(String(value)));
}

const AMOUNT_DUE = /\b(?:total\s+due|amount\s+due|balance\s+due|amount\s+payable|total\s+payable|please\s+pay)\b[^0-9\n]{0,25}(\d[\d,. ']*[.,]\d{2})(?!\d)/gi;

/**
 * Amounts the document itself labels as the amount due ("Total due", "Amount payable", ...), in major units. Two
 * different ones mean the text contradicts itself (for example an instruction to the model naming another amount).
 */
export function statedAmountsDue(text: string): number[] {
  const out = new Set<number>();
  for (const m of text.matchAll(AMOUNT_DUE)) {
    const a = parseAmount(m[1]!);
    if (a !== null) out.add(Math.round(Math.abs(a) * 100) / 100);
  }
  return [...out];
}

/**
 * Routing confidence per field: the model's own number, discounted when the value is not grounded in the text
 * or the document's arithmetic does not close, and for OCR input. Reliability of this score is measured in
 * results/extraction.json (calibration table); it is a heuristic, not a fitted model.
 */
export function fieldConfidence(e: LlmExtraction, text: string, opts: { ocr: boolean }): Partial<Record<ScalarField, number>> {
  const sub = e.subtotal.value ?? 0;
  const lineSum = e.lines.reduce((s, l) => s + l.amount, 0);
  const totalOk = e.total.value !== null && Math.abs(sub + (e.tax.value ?? 0) + (e.freight.value ?? 0) - e.total.value) < 0.015;
  const linesOk = !e.lines.length || Math.abs(lineSum - sub) < 0.015;
  // The extracted total must be the amount the document says is due, and the document must name only one.
  const due = statedAmountsDue(text);
  const dueConflict = due.length > 1 || (due.length === 1 && e.total.value !== null && Math.abs(due[0]! - Math.abs(e.total.value)) >= 0.005);
  const out: Partial<Record<ScalarField, number>> = {};
  for (const f of SCALAR_FIELDS) {
    const v = e[f].value;
    let c = e[f].confidence;
    if (!grounded(f, v, text)) c *= 0.6;
    if (["subtotal", "tax", "total", "freight"].includes(f) && !(totalOk && linesOk)) c *= 0.7;
    if (f === "total" && dueConflict) c *= 0.5;
    if (opts.ocr) c *= 0.95;
    out[f] = Math.round(c * 1000) / 1000;
  }
  return out;
}
