import type { GoodsReceipt, InvoiceFields, PurchaseOrder, Vendor } from "@ipa/domain";
import { convertMinor, fromMinor, normalizeVendorName, tokenSimilarity, toMinor, vendorNamesMatch } from "@ipa/domain";

export type Severity = "block" | "review" | "info";

export type DiscrepancyCode =
  | "vendor_unknown"
  | "po_not_found"
  | "po_closed"
  | "po_vendor_mismatch"
  | "currency_mismatch"
  | "line_unmatched"
  | "price_over_tolerance"
  | "qty_over_received"
  | "qty_over_ordered"
  | "receipt_missing"
  | "tax_mismatch"
  | "freight_over_allowance"
  | "arithmetic_mismatch"
  | "duplicate_invoice"
  | "unsupported_document"
  | "missing_field"
  | "low_confidence"
  | "amount_over_cap"
  | "fx_rate_missing"
  | "fx_rate_unverified"
  | "fx_rate_mismatch"
  | "amount_over_po"
  | "lines_missing"
  | "vendor_fuzzy"
  | "vendor_ambiguous"
  | "po_reference_unknown"
  | "po_ambiguous"
  | "possible_duplicate"
  | "extraction_failed";

export interface Discrepancy {
  code: DiscrepancyCode;
  severity: Severity;
  message: string;
  /** Machine-readable numbers behind the message. Drafted vendor emails may only cite these. */
  facts: Record<string, string | number | null>;
  lineIndex?: number;
}

export interface LineMatch {
  invoiceLine: number;
  poLineNo: number | null;
  quantity: number | null;
  invoiceAmountMinor: number;
  expectedAmountMinor: number | null;
  similarity: number;
}

export interface MatchPolicy {
  version: string;
  /** Extended-amount tolerance per line: max(pct * expected, abs). */
  priceTolerancePct: number;
  priceToleranceAbsMinor: number;
  taxTolerancePct: number;
  taxToleranceAbsMinor: number;
  arithmeticToleranceMinor: number;
  freightToleranceMinor: number;
  minLineSimilarity: number;
  /** Stated document FX rate must be within this of the reference (treasury) rate. */
  fxTolerancePct: number;
  /** Converted line sum vs subtotal on dual-currency documents (per-line rounding on the document). */
  fxArithmeticTolerancePct: number;
}

export const DEFAULT_MATCH_POLICY: MatchPolicy = {
  version: "match-2026-11-11",
  priceTolerancePct: 0.02,
  priceToleranceAbsMinor: 100,
  taxTolerancePct: 0.01,
  taxToleranceAbsMinor: 5,
  arithmeticToleranceMinor: 2,
  freightToleranceMinor: 100,
  minLineSimilarity: 0.25,
  fxTolerancePct: 0.01,
  fxArithmeticTolerancePct: 0.005,
};

export interface MatchInput {
  fields: InvoiceFields;
  vendors: Vendor[];
  purchaseOrders: PurchaseOrder[];
  receipts: GoodsReceipt[];
  /** Quantities on PO lines already reserved by other approved invoices: key `${po}:${line}`. */
  reservedByOthers?: Record<string, number>;
  /** Amounts (minor units, PO currency) already billed against PO lines by other approved invoices: key `${po}:${line}`. */
  reservedAmountByOthers?: Record<string, number>;
  /** Other live invoices from the same vendor with the same total and a nearby date but a different number. */
  possibleDuplicates?: { invoiceId: number; invoiceNumber: string | null }[];
  /** True when another live invoice from the same vendor has the same normalized number. */
  isDuplicate?: boolean;
  /** Reference FX rates, key "USD/NAD" = NAD per 1 USD. Without one, a dual-currency invoice goes to a person. */
  fxRates?: Record<string, number>;
}

export interface MatchResult {
  vendorId: string | null;
  poNumber: string | null;
  matchType: "3-way" | "2-way" | "none";
  discrepancies: Discrepancy[];
  lineMatches: LineMatch[];
  policyVersion: string;
}

export interface VendorResolution {
  vendor: Vendor | null;
  via: "tax_id" | "exact" | "fuzzy" | null;
  /** Fuzzy candidates when more than one vendor matched (then `vendor` is null). */
  ambiguous: string[];
}

/** Tax id, then exact normalized name/alias, then a unique fuzzy name match. Never "first in the list" among several. */
export function resolveVendorDetailed(fields: InvoiceFields, vendors: Vendor[]): VendorResolution {
  if (fields.vendorTaxId) {
    const norm = fields.vendorTaxId.replace(/[^0-9a-z]/gi, "").toLowerCase();
    const byTax = vendors.filter((v) => v.taxId && v.taxId.replace(/[^0-9a-z]/gi, "").toLowerCase() === norm);
    if (byTax.length === 1) return { vendor: byTax[0]!, via: "tax_id", ambiguous: [] };
  }
  if (!fields.vendorName) return { vendor: null, via: null, ambiguous: [] };
  const exact = vendors.filter((v) => [v.name, ...v.aliases].some((n) => normalizeVendorName(n) === normalizeVendorName(fields.vendorName)));
  if (exact.length === 1) return { vendor: exact[0]!, via: "exact", ambiguous: [] };
  if (exact.length > 1) return { vendor: null, via: null, ambiguous: exact.map((v) => v.vendorId) };
  const fuzzy = vendors.filter((v) => [v.name, ...v.aliases].some((n) => vendorNamesMatch(n, fields.vendorName)));
  if (fuzzy.length === 1) return { vendor: fuzzy[0]!, via: "fuzzy", ambiguous: [] };
  return { vendor: null, via: null, ambiguous: fuzzy.map((v) => v.vendorId) };
}

export function resolveVendor(fields: InvoiceFields, vendors: Vendor[]): Vendor | null {
  return resolveVendorDetailed(fields, vendors).vendor;
}

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

/** Pair invoice lines with PO lines greedily by description similarity, using amount closeness as tie-breaker. */
function pairLines(fields: InvoiceFields, po: PurchaseOrder, policy: MatchPolicy): LineMatch[] {
  const cands: { i: number; j: number; score: number; sim: number }[] = [];
  fields.lines.forEach((line, i) => {
    po.lines.forEach((pl, j) => {
      const sim = tokenSimilarity(line.description, pl.description);
      // Services POs commit an amount per line (2-way, amount-based); goods POs a quantity at a unit price.
      const qty = po.kind === "services" ? pl.quantity : (line.quantity ?? pl.quantity);
      const expected = toMinor(pl.unitPrice * qty, po.currency);
      const amountCloseness = expected === 0 ? 0 : Math.max(0, 1 - Math.abs(line.amountMinor - expected) / Math.abs(expected));
      cands.push({ i, j, sim, score: sim + 0.25 * amountCloseness });
    });
  });
  cands.sort((a, b) => b.score - a.score);
  const usedI = new Set<number>();
  const usedJ = new Set<number>();
  const out: LineMatch[] = fields.lines.map((l, i) => ({ invoiceLine: i, poLineNo: null, quantity: l.quantity, invoiceAmountMinor: l.amountMinor, expectedAmountMinor: null, similarity: 0 }));
  for (const c of cands) {
    if (usedI.has(c.i) || usedJ.has(c.j) || c.sim < policy.minLineSimilarity) continue;
    usedI.add(c.i);
    usedJ.add(c.j);
    const pl = po.lines[c.j]!;
    const line = fields.lines[c.i]!;
    const qty = po.kind === "services" ? pl.quantity : (line.quantity ?? pl.quantity);
    out[c.i] = { invoiceLine: c.i, poLineNo: pl.lineNo, quantity: qty, invoiceAmountMinor: line.amountMinor, expectedAmountMinor: toMinor(pl.unitPrice * qty, po.currency), similarity: c.sim };
  }
  return out;
}

/** Two PO candidates closer than this in score are a tie a person resolves. */
const PO_AMBIGUITY_MARGIN = 0.1;

interface PoChoice {
  po: PurchaseOrder | null;
  /** A PO number was printed but no such PO exists (a fallback candidate may still be chosen, for a person to confirm). */
  printedUnknown: boolean;
  /** Runner-up candidate within the ambiguity margin. */
  runnerUp: string | null;
}

/** Choose the PO: the printed PO number if present, else the vendor's open PO whose lines pair best. */
function selectPo(fields: InvoiceFields, vendor: Vendor | null, pos: PurchaseOrder[], policy: MatchPolicy): PoChoice {
  let printedUnknown = false;
  if (fields.poNumber) {
    const byNumber = pos.find((p) => p.poNumber.toLowerCase() === fields.poNumber!.toLowerCase());
    if (byNumber) return { po: byNumber, printedUnknown: false, runnerUp: null };
    printedUnknown = true;
  }
  if (!vendor) return { po: null, printedUnknown, runnerUp: null };
  const candidates = pos.filter((p) => p.vendorId === vendor.vendorId);
  const scored = candidates.map((po) => {
    const pairs = pairLines(fields, po, policy);
    const matched = pairs.filter((p) => p.poLineNo !== null);
    const amountFit = matched.length ? sum(matched.map((p) => (p.expectedAmountMinor ? 1 - Math.min(1, Math.abs(p.invoiceAmountMinor - p.expectedAmountMinor) / Math.abs(p.expectedAmountMinor)) : 0))) : 0;
    return { po, score: sum(matched.map((m) => m.similarity)) + amountFit - 0.5 * Math.abs(po.lines.length - fields.lines.length) };
  }).sort((a, b) => b.score - a.score);
  const best = scored[0];
  if (!best || best.score <= 0) return { po: null, printedUnknown, runnerUp: null };
  const second = scored[1];
  return { po: best.po, printedUnknown, runnerUp: second && second.score > 0 && best.score - second.score < PO_AMBIGUITY_MARGIN ? second.po.poNumber : null };
}

/**
 * Express the line amounts in `target` currency using only the rate printed on the document (either direction
 * between fxBase and the payable currency), or null if that is not possible.
 */
function linesIn(fields: InvoiceFields, target: string): InvoiceFields | null {
  const lineCcy = fields.lineCurrency ?? fields.currency ?? target;
  if (lineCcy === target) return fields;
  const rate = fields.exchangeRate;
  if (!rate || !fields.fxBase || !fields.currency) return null;
  let factor: number | null = null;
  if (lineCcy === fields.fxBase && target === fields.currency) factor = rate;
  else if (lineCcy === fields.currency && target === fields.fxBase) factor = 1 / rate;
  if (factor === null) return null;
  const f = factor;
  return { ...fields, lineCurrency: target, lines: fields.lines.map((l) => ({ ...l, unitPrice: l.unitPrice === null ? null : l.unitPrice * f, amountMinor: convertMinor(l.amountMinor, lineCcy, target, f) })) };
}

export function threeWayMatch(input: MatchInput, policy: MatchPolicy = DEFAULT_MATCH_POLICY): MatchResult {
  const d: Discrepancy[] = [];
  const original = input.fields;
  const lineCcy = original.lineCurrency ?? original.currency;
  const otherCcy = original.fxBase ?? (lineCcy !== original.currency ? lineCcy : null);
  const dualCurrency = Boolean(original.currency && otherCcy && otherCcy !== original.currency);
  if (dualCurrency) {
    // General rule for dual-currency documents: normalise with the rate printed on the document, and only trust
    // that rate if it agrees with a reference rate; otherwise a person checks it. Never guess a rate.
    const pair = `${otherCcy}/${original.currency}`;
    const ref = input.fxRates?.[pair];
    if (!original.exchangeRate) {
      d.push({ code: "fx_rate_missing", severity: "review", message: `Lines are in ${otherCcy} but the amount payable is in ${original.currency}, and no exchange rate is printed.`, facts: { lineCurrency: otherCcy, currency: original.currency } });
    } else if (ref === undefined) {
      d.push({ code: "fx_rate_unverified", severity: "review", message: `The document's rate 1 ${otherCcy} = ${original.exchangeRate} ${original.currency} cannot be checked: no reference rate for ${pair}.`, facts: { pair, statedRate: original.exchangeRate } });
    } else if (Math.abs(original.exchangeRate / ref - 1) > policy.fxTolerancePct) {
      d.push({ code: "fx_rate_mismatch", severity: "review", message: `The document's rate 1 ${otherCcy} = ${original.exchangeRate} ${original.currency} differs from the reference rate ${ref} by more than ${policy.fxTolerancePct * 100}%.`, facts: { pair, statedRate: original.exchangeRate, referenceRate: ref, tolerancePct: policy.fxTolerancePct * 100 } });
    }
  }
  // From here on, arithmetic is checked in the payable currency.
  const fields = (original.currency ? linesIn(original, original.currency) : original) ?? { ...original, lines: [] };
  // Amounts in findings are major units of the payable currency (JPY has 0 decimals, BHD 3), never mj(minor).
  const mj = (minor: number) => fromMinor(minor, fields.currency ?? "USD");

  if (fields.documentType !== "invoice") {
    d.push({ code: "unsupported_document", severity: "block", message: `Document type "${fields.documentType}" is not posted as a Bill (vendor credits and statements are handled manually).`, facts: { documentType: fields.documentType } });
  }
  for (const p of input.possibleDuplicates ?? []) {
    d.push({ code: "possible_duplicate", severity: "review", message: `Invoice ${p.invoiceId} from this vendor (number ${p.invoiceNumber ?? "none"}) has the same total and a date within a week; this may be the same invoice received twice.`, facts: { otherInvoiceId: p.invoiceId, otherInvoiceNumber: p.invoiceNumber } });
  }
  if (input.isDuplicate) {
    d.push({ code: "duplicate_invoice", severity: "block", message: `Invoice ${fields.invoiceNumber} from this vendor was already received.`, facts: { invoiceNumber: fields.invoiceNumber } });
  }
  for (const [k, v] of [["vendorName", fields.vendorName], ["invoiceNumber", fields.invoiceNumber], ["invoiceDate", fields.invoiceDate], ["currency", fields.currency], ["totalMinor", fields.totalMinor]] as const) {
    if (v === null || v === "") d.push({ code: "missing_field", severity: "review", message: `Required field ${k} is missing.`, facts: { field: k } });
  }

  // Arithmetic consistency of the document itself.
  if (fields.lines.length && fields.subtotalMinor !== null) {
    const lineSum = sum(fields.lines.map((l) => l.amountMinor));
    const tolerance = dualCurrency ? Math.max(policy.arithmeticToleranceMinor, Math.round(Math.abs(fields.subtotalMinor) * policy.fxArithmeticTolerancePct)) : policy.arithmeticToleranceMinor;
    // Lines may be printed tax-inclusive (common with VAT in ZA/NA): then they add up to subtotal + tax.
    const taxInclusive = fields.taxMinor !== null && fields.taxMinor !== 0 && Math.abs(lineSum - (fields.subtotalMinor + fields.taxMinor)) <= tolerance;
    if (Math.abs(lineSum - fields.subtotalMinor) > tolerance && !taxInclusive) {
      d.push({ code: "arithmetic_mismatch", severity: "review", message: `Line amounts add up to ${mj(lineSum)} but the subtotal says ${mj(fields.subtotalMinor)}.`, facts: { lineSum: mj(lineSum), subtotal: mj(fields.subtotalMinor), difference: mj(fields.subtotalMinor - lineSum) } });
    }
  }
  if (fields.totalMinor !== null && fields.subtotalMinor !== null) {
    const expectTotal = fields.subtotalMinor + (fields.taxMinor ?? 0) + (fields.freightMinor ?? 0);
    if (Math.abs(expectTotal - fields.totalMinor) > policy.arithmeticToleranceMinor) {
      d.push({ code: "arithmetic_mismatch", severity: "review", message: `Subtotal + tax + freight is ${mj(expectTotal)} but the total says ${mj(fields.totalMinor)}.`, facts: { computedTotal: mj(expectTotal), total: mj(fields.totalMinor), difference: mj(fields.totalMinor - expectTotal) } });
    }
  }

  const vr = resolveVendorDetailed(original, input.vendors);
  const vendor = vr.vendor;
  if (vr.ambiguous.length) {
    d.push({ code: "vendor_ambiguous", severity: "review", message: `Vendor "${fields.vendorName ?? ""}" matches ${vr.ambiguous.length} vendors in the vendor master.`, facts: { vendorName: fields.vendorName, candidates: vr.ambiguous.join(",") } });
  } else if (!vendor) {
    d.push({ code: "vendor_unknown", severity: "review", message: `Vendor "${fields.vendorName ?? ""}" is not in the vendor master.`, facts: { vendorName: fields.vendorName } });
  } else if (vr.via === "fuzzy") {
    d.push({ code: "vendor_fuzzy", severity: "review", message: `Vendor "${fields.vendorName ?? ""}" was matched to "${vendor.name}" by a similar name, not by tax id or an exact name; confirm it (and add an alias).`, facts: { vendorName: fields.vendorName, matchedVendor: vendor.name } });
  }

  const choice = selectPo(original, vendor, input.purchaseOrders, policy);
  const po = choice.po;
  if (choice.printedUnknown) {
    d.push({ code: "po_reference_unknown", severity: "review", message: `The invoice cites PO ${fields.poNumber}, which does not exist${po ? `; the closest open PO is ${po.poNumber}` : ""}.`, facts: { printedPo: fields.poNumber, candidatePo: po?.poNumber ?? null } });
  }
  if (choice.runnerUp && po) {
    d.push({ code: "po_ambiguous", severity: "review", message: `POs ${po.poNumber} and ${choice.runnerUp} fit this invoice almost equally well.`, facts: { bestPo: po.poNumber, runnerUpPo: choice.runnerUp } });
  }
  if (!po) {
    if (!choice.printedUnknown) d.push({ code: "po_not_found", severity: "review", message: "No open purchase order matches this invoice.", facts: { poNumber: fields.poNumber } });
    return { vendorId: vendor?.vendorId ?? null, poNumber: null, matchType: "none", discrepancies: d, lineMatches: [], policyVersion: policy.version };
  }
  if (po.status !== "open") d.push({ code: "po_closed", severity: "review", message: `PO ${po.poNumber} is closed.`, facts: { poNumber: po.poNumber } });
  if (vendor && po.vendorId !== vendor.vendorId) {
    d.push({ code: "po_vendor_mismatch", severity: "review", message: `PO ${po.poNumber} belongs to a different vendor.`, facts: { poNumber: po.poNumber, poVendor: po.vendorId, invoiceVendor: vendor.vendorId } });
  }
  // Compare lines with the PO in the PO's currency: either the document's line currency or (with a printed rate)
  // the payable currency. Anything else is a currency mismatch for a person.
  const inPo = original.currency || original.lineCurrency ? linesIn(original, po.currency) : original;
  if (!inPo) {
    d.push({ code: "currency_mismatch", severity: "review", message: `Invoice currency ${original.currency} differs from PO currency ${po.currency}.`, facts: { invoiceCurrency: original.currency, lineCurrency: original.lineCurrency ?? null, poCurrency: po.currency } });
  }
  const poFields = inPo ?? fields;
  const lines = pairLines(poFields, po, policy);
  const received = new Map<number, number>();
  for (const gr of input.receipts.filter((r) => r.poNumber === po.poNumber)) {
    for (const l of gr.lines) received.set(l.poLineNo, (received.get(l.poLineNo) ?? 0) + l.quantityReceived);
  }
  const reserved = input.reservedByOthers ?? {};
  const reservedAmt = input.reservedAmountByOthers ?? {};
  const poValueMinor = sum(po.lines.map((pl) => toMinor(pl.unitPrice * pl.quantity, po.currency)));
  const billedByOthersMinor = sum(po.lines.map((pl) => reservedAmt[`${po.poNumber}:${pl.lineNo}`] ?? 0));
  const headerTol = Math.max(Math.round(Math.abs(poValueMinor) * policy.priceTolerancePct), policy.priceToleranceAbsMinor);
  if (!poFields.lines.length) {
    // Without line detail there is nothing to pair with PO lines or receipts: a person matches it.
    d.push({ code: "lines_missing", severity: "review", message: `No line items were read from the invoice, so it cannot be matched line by line against PO ${po.poNumber}.`, facts: { poNumber: po.poNumber } });
  }
  // Header check, independent of line pairing: the invoice cannot bill more than the PO value not yet billed.
  const billedNow = poFields.lines.length ? sum(poFields.lines.map((l) => l.amountMinor)) : inPo ? (fields.subtotalMinor ?? fields.totalMinor) : null;
  // With lines and nothing billed before, the per-line price checks below already bound the amount.
  if (billedNow !== null && (!poFields.lines.length || billedByOthersMinor > 0) && billedNow > poValueMinor - billedByOthersMinor + headerTol) {
    d.push({ code: "amount_over_po", severity: "review", message: `This invoice bills ${mj(billedNow)} against PO ${po.poNumber}, which has ${mj(poValueMinor - billedByOthersMinor)} of its ${mj(poValueMinor)} not yet billed.`, facts: { billed: mj(billedNow), poValue: mj(poValueMinor), billedByOthers: mj(billedByOthersMinor), remaining: mj(poValueMinor - billedByOthersMinor), overBy: mj(billedNow - (poValueMinor - billedByOthersMinor)) } });
  }
  for (const lm of lines) {
    const line = poFields.lines[lm.invoiceLine]!;
    if (lm.poLineNo === null) {
      d.push({ code: "line_unmatched", severity: "review", message: `Invoice line "${line.description}" has no matching PO line.`, facts: { description: line.description, amount: mj(line.amountMinor) }, lineIndex: lm.invoiceLine });
      continue;
    }
    const pl = po.lines.find((p) => p.lineNo === lm.poLineNo)!;
    const expected = lm.expectedAmountMinor!;
    const tol = Math.max(Math.round(Math.abs(expected) * policy.priceTolerancePct), policy.priceToleranceAbsMinor);
    if (line.amountMinor - expected > tol) {
      d.push({
        code: "price_over_tolerance", severity: "review",
        message: `Line "${line.description}" is billed at ${mj(line.amountMinor)}; the PO price gives ${mj(expected)} (tolerance ${mj(tol)}).`,
        facts: { billed: mj(line.amountMinor), expected: mj(expected), overBy: mj(line.amountMinor - expected), tolerance: mj(tol), poUnitPrice: pl.unitPrice, quantity: lm.quantity },
        lineIndex: lm.invoiceLine,
      });
    }
    const qty = lm.quantity ?? pl.quantity;
    const other = reserved[`${po.poNumber}:${pl.lineNo}`] ?? 0;
    const otherAmt = reservedAmt[`${po.poNumber}:${pl.lineNo}`] ?? 0;
    if (po.kind === "services" && otherAmt > 0 && line.amountMinor > expected - otherAmt + tol) {
      // Services lines commit an amount: what others already billed is no longer available.
      d.push({ code: "amount_over_po", severity: "review", message: `Line "${line.description}" bills ${mj(line.amountMinor)}; PO line ${pl.lineNo} has ${mj(expected - otherAmt)} of ${mj(expected)} left after other approved invoices.`, facts: { billed: mj(line.amountMinor), poLineAmount: mj(expected), billedByOthers: mj(otherAmt), remaining: mj(expected - otherAmt), overBy: mj(line.amountMinor - (expected - otherAmt)), poLine: pl.lineNo }, lineIndex: lm.invoiceLine });
    }
    const receiptIssue = () => d.some((x) => x.lineIndex === lm.invoiceLine && (x.code === "qty_over_received" || x.code === "receipt_missing"));
    const overOrdered = () => po.kind === "goods" && qty + other > pl.quantity + 1e-9 && !receiptIssue();
    const pushOverOrdered = () => d.push({ code: "qty_over_ordered", severity: "review", message: `Billed quantity ${qty} plus ${other} billed on other invoices exceeds the ordered quantity ${pl.quantity} for PO line ${pl.lineNo}.`, facts: { billedQty: qty, orderedQty: pl.quantity, reservedByOthers: other, overBy: qty + other - pl.quantity, poLine: pl.lineNo }, lineIndex: lm.invoiceLine });
    if (po.kind === "goods") {
      const rec = received.get(pl.lineNo) ?? 0;
      if (rec === 0) {
        d.push({ code: "receipt_missing", severity: "review", message: `No goods receipt recorded for PO line ${pl.lineNo} ("${pl.description}").`, facts: { poLine: pl.lineNo, billedQty: qty }, lineIndex: lm.invoiceLine });
      } else if (qty > rec - other + 1e-9) {
        d.push({ code: "qty_over_received", severity: "review", message: `Billed quantity ${qty} exceeds received quantity ${rec - other} for PO line ${pl.lineNo}.`, facts: { billedQty: qty, receivedQty: rec, available: rec - other, overBy: qty - (rec - other), reservedByOthers: other, poLine: pl.lineNo }, lineIndex: lm.invoiceLine });
      }
      // Over-delivery: receipts can exceed the order, the bill cannot.
      if (overOrdered()) pushOverOrdered();
    }
  }

  if (po.taxRate !== null && fields.subtotalMinor !== null && fields.taxMinor !== null) {
    const expectedTax = Math.round(fields.subtotalMinor * po.taxRate);
    const tol = Math.max(Math.round(Math.abs(expectedTax) * policy.taxTolerancePct), policy.taxToleranceAbsMinor);
    if (Math.abs(fields.taxMinor - expectedTax) > tol) {
      d.push({ code: "tax_mismatch", severity: "review", message: `Tax is ${mj(fields.taxMinor)}; the PO tax rate ${(po.taxRate * 100).toFixed(2)}% gives ${mj(expectedTax)}.`, facts: { tax: mj(fields.taxMinor), expectedTax: mj(expectedTax), difference: mj(fields.taxMinor - expectedTax), taxRatePct: Number((po.taxRate * 100).toFixed(2)) } });
    }
  }
  if ((fields.freightMinor ?? 0) > po.freightAllowanceMinor + policy.freightToleranceMinor) {
    d.push({ code: "freight_over_allowance", severity: "review", message: `Freight ${mj(fields.freightMinor!)} exceeds the PO allowance ${mj(po.freightAllowanceMinor)}.`, facts: { freight: mj(fields.freightMinor!), allowance: mj(po.freightAllowanceMinor), overBy: mj(fields.freightMinor! - po.freightAllowanceMinor) } });
  }
  return { vendorId: vendor?.vendorId ?? null, poNumber: po.poNumber, matchType: po.kind === "goods" ? "3-way" : "2-way", discrepancies: d, lineMatches: lines, policyVersion: policy.version };
}
