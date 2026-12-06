import { describe, expect, it } from "vitest";
import type { GoodsReceipt, InvoiceFields, PurchaseOrder, Vendor } from "@ipa/domain";
import { vendorNamesMatch } from "@ipa/domain";
import { DEFAULT_MATCH_POLICY, route, threeWayMatch } from "../src/index.ts";
import type { MatchInput } from "../src/index.ts";

const vendor: Vendor = { vendorId: "V1", name: "Nordhafen Workshop Supplies GmbH", aliases: [], taxId: null, qboVendorId: "56", currency: "EUR" };
const other: Vendor = { vendorId: "V2", name: "Pennine Tyre & Parts Limited", aliases: [], taxId: null, qboVendorId: "57", currency: "EUR" };

const fields = (over: Partial<InvoiceFields> = {}): InvoiceFields => ({
  vendorName: "Nordhafen Workshop Supplies GmbH & Co. KG", vendorTaxId: null, invoiceNumber: "IN0089266", poNumber: null,
  invoiceDate: "2026-04-30", dueDate: null, currency: "EUR", documentType: "invoice",
  subtotalMinor: 300000, taxMinor: 57000, freightMinor: null, totalMinor: 357000,
  lines: [
    { description: "Brake pads, trailer axle set", quantity: 10, unitPrice: 100, amountMinor: 100000 },
    { description: "Hydraulic hose 1/2in, per metre", quantity: 40, unitPrice: 50, amountMinor: 200000 },
  ],
  ...over,
});

const po = (over: Partial<PurchaseOrder> = {}): PurchaseOrder => ({
  poNumber: "PO-1", vendorId: "V1", currency: "EUR", kind: "goods", status: "open", taxRate: 0.19, freightAllowanceMinor: 0,
  lines: [
    { lineNo: 1, description: "Brake pads trailer axle set", quantity: 10, unitPrice: 100 },
    { lineNo: 2, description: "Hydraulic hose 1/2in per metre", quantity: 40, unitPrice: 50 },
  ],
  ...over,
});

const gr = (q1: number, q2: number, n = "GR-1"): GoodsReceipt => ({ grNumber: n, poNumber: "PO-1", receivedAt: "2026-04-20", lines: [{ poLineNo: 1, quantityReceived: q1 }, { poLineNo: 2, quantityReceived: q2 }] });

const input = (over: Partial<MatchInput> = {}): MatchInput => ({ fields: fields(), vendors: [vendor, other], purchaseOrders: [po()], receipts: [gr(10, 40)], ...over });
const codes = (i: MatchInput) => threeWayMatch(i).discrepancies.map((d) => d.code);
const conf = { vendor_name: 0.99, invoice_number: 0.99, invoice_date: 0.99, currency: 0.99, total: 0.99 };

describe("threeWayMatch", () => {
  it("clean 3-way match has no discrepancies and auto-approves with confident fields", () => {
    const m = threeWayMatch(input());
    expect(m.discrepancies).toEqual([]);
    expect(m.matchType).toBe("3-way");
    expect(route({ match: m, totalMinor: 357000, confidence: conf }).decision).toBe("AUTO_APPROVE");
  });
  it("price within tolerance passes; over tolerance is flagged", () => {
    expect(codes(input({ purchaseOrders: [po({ lines: [{ lineNo: 1, description: "Brake pads trailer axle set", quantity: 10, unitPrice: 99 }, po().lines[1]!] })] }))).toEqual([]);
    expect(codes(input({ purchaseOrders: [po({ lines: [{ lineNo: 1, description: "Brake pads trailer axle set", quantity: 10, unitPrice: 90 }, po().lines[1]!] })] }))).toEqual(["price_over_tolerance"]);
  });
  it("partial receipts are summed; short receipt is flagged", () => {
    expect(codes(input({ receipts: [gr(4, 40, "GR-1"), { ...gr(6, 0, "GR-2") }] }))).toEqual([]);
    expect(codes(input({ receipts: [gr(4, 40)] }))).toEqual(["qty_over_received"]);
    expect(codes(input({ receipts: [] }))).toEqual(["receipt_missing", "receipt_missing"]);
  });
  it("quantities reserved by other approved invoices are not available", () => {
    expect(codes(input({ reservedByOthers: { "PO-1:1": 5 } }))).toEqual(["qty_over_received"]);
  });
  it("tax, freight, currency and arithmetic checks", () => {
    expect(codes(input({ purchaseOrders: [po({ taxRate: 0.07 })] }))).toEqual(["tax_mismatch"]);
    expect(codes(input({ fields: fields({ freightMinor: 5000, totalMinor: 362000 }) }))).toEqual(["freight_over_allowance"]);
    expect(codes(input({ fields: fields({ freightMinor: 5000, totalMinor: 362000 }), purchaseOrders: [po({ freightAllowanceMinor: 5000 })] }))).toEqual([]);
    expect(codes(input({ purchaseOrders: [po({ currency: "USD" })] }))).toContain("currency_mismatch");
    expect(codes(input({ fields: fields({ totalMinor: 360000 }) }))).toEqual(["arithmetic_mismatch"]);
  });
  it("selects the right PO among the vendor's open POs without a printed PO number", () => {
    const distractor = po({ poNumber: "PO-0", lines: [{ lineNo: 1, description: "Angle grinder discs 115mm", quantity: 5, unitPrice: 20 }] });
    const m = threeWayMatch(input({ purchaseOrders: [distractor, po()] }));
    expect(m.poNumber).toBe("PO-1");
  });
  it("2-way match for services ignores receipts", () => {
    const svc = po({ kind: "services" });
    expect(threeWayMatch(input({ purchaseOrders: [svc], receipts: [] })).discrepancies).toEqual([]);
    expect(threeWayMatch(input({ purchaseOrders: [svc], receipts: [] })).matchType).toBe("2-way");
  });
  it("unknown vendor / missing PO go to review; duplicates and credit notes are rejected", () => {
    expect(codes(input({ vendors: [other] }))).toEqual(["vendor_unknown", "po_not_found"]);
    const dup = threeWayMatch(input({ isDuplicate: true }));
    expect(route({ match: dup, totalMinor: 357000, confidence: conf }).decision).toBe("REJECT");
    const credit = threeWayMatch(input({ fields: fields({ documentType: "credit_note" }) }));
    expect(route({ match: credit, totalMinor: 357000, confidence: conf }).decision).toBe("REJECT");
  });
});

describe("route", () => {
  const m = () => threeWayMatch(input());
  it("low confidence, missing confidence and cap send to review", () => {
    expect(route({ match: m(), totalMinor: 357000, confidence: { ...conf, total: 0.5 } }).decision).toBe("NEEDS_REVIEW");
    expect(route({ match: m(), totalMinor: 357000, confidence: null }).decision).toBe("NEEDS_REVIEW");
    expect(route({ match: m(), totalMinor: 357000, confidence: conf }, { version: "t", minFieldConfidence: 0.9, autoApproveCapMinor: 1000, autoApproveEnabled: true }).decision).toBe("NEEDS_REVIEW");
  });
  it("kill switch disables all auto-approval", () => {
    expect(route({ match: m(), totalMinor: 357000, confidence: conf }, { version: "t", minFieldConfidence: 0.9, autoApproveCapMinor: 1e9, autoApproveEnabled: false }).decision).toBe("NEEDS_REVIEW");
  });
  it("human-verified fields skip confidence gating but not matching", () => {
    expect(route({ match: m(), totalMinor: 357000, confidence: null, humanVerified: true }).decision).toBe("AUTO_APPROVE");
  });
});

describe("dual-currency documents (lines in one currency, amount payable in another)", () => {
  // Lines and PO in USD; the vendor prints 1 USD = 18.392 NAD and asks for payment in NAD.
  const usdPo = po({ currency: "USD", taxRate: null, kind: "services", lines: [{ lineNo: 1, description: "Customs clearance fee", quantity: 1, unitPrice: 136.39 }, { lineNo: 2, description: "Documentation fee", quantity: 1, unitPrice: 26.02 }] });
  const dual = (over: Partial<InvoiceFields> = {}): InvoiceFields => fields({
    currency: "NAD", lineCurrency: "USD", fxBase: "USD", exchangeRate: 18.392, subtotalMinor: 298_700, taxMinor: 0, totalMinor: 298_700,
    lines: [{ description: "Customs clearance fee", quantity: 1, unitPrice: 136.39, amountMinor: 13_639 }, { description: "Documentation fee", quantity: 1, unitPrice: 26.02, amountMinor: 2_602 }],
    ...over,
  });
  const nadVendor = { ...vendor, currency: "NAD" };
  const run = (f: InvoiceFields, fxRates?: Record<string, number>) => threeWayMatch({ fields: f, vendors: [nadVendor], purchaseOrders: [usdPo], receipts: [], fxRates }).discrepancies.map((x) => x.code);

  it("converts with the printed rate and passes when a reference rate agrees", () => {
    expect(run(dual(), { "USD/NAD": 18.4 })).toEqual([]);
  });
  it("routes to a person when no reference rate exists or the printed rate is off by more than 1%", () => {
    expect(run(dual())).toEqual(["fx_rate_unverified"]);
    expect(run(dual(), { "USD/NAD": 17.5 })).toEqual(["fx_rate_mismatch"]);
  });
  it("routes to a person when the rate is not printed (never guesses)", () => {
    const codes = run(dual({ exchangeRate: null }), { "USD/NAD": 18.4 });
    expect(codes[0]).toBe("fx_rate_missing");
  });
  it("still catches a real price problem after conversion", () => {
    const cheaper = { ...usdPo, lines: [{ ...usdPo.lines[0]!, unitPrice: 120 }, usdPo.lines[1]!] };
    const m = threeWayMatch({ fields: dual(), vendors: [nadVendor], purchaseOrders: [cheaper], receipts: [], fxRates: { "USD/NAD": 18.4 } });
    expect(m.discrepancies.map((x) => x.code)).toEqual(["price_over_tolerance"]);
  });
  it("a PO raised in the payable currency is compared after converting the lines", () => {
    const nadPo = { ...usdPo, currency: "NAD", lines: usdPo.lines.map((l) => ({ ...l, unitPrice: Math.round(l.unitPrice * 18.392 * 100) / 100 })) };
    const m = threeWayMatch({ fields: dual(), vendors: [nadVendor], purchaseOrders: [nadPo], receipts: [], fxRates: { "USD/NAD": 18.392 } });
    expect(m.discrepancies).toEqual([]);
  });
  it("lines read from the payable-currency column are converted back to the PO currency", () => {
    const nadLines = dual({ lineCurrency: "NAD", lines: [{ description: "Customs clearance fee", quantity: 1, unitPrice: null, amountMinor: 250_848 }, { description: "Documentation fee", quantity: 1, unitPrice: null, amountMinor: 47_856 }] });
    expect(run(nadLines, { "USD/NAD": 18.4 })).toEqual([]);
  });
  it("an ordinary invoice in a third currency is still a currency mismatch", () => {
    expect(threeWayMatch({ fields: fields({ currency: "GBP" }), vendors: [vendor], purchaseOrders: [po()], receipts: [gr(10, 40)] }).discrepancies.map((x) => x.code)).toEqual(["currency_mismatch"]);
  });
});

describe("PO consumption across invoices (regressions)", () => {
  const svcPo = po({ poNumber: "PO-S", kind: "services", taxRate: null, lines: [{ lineNo: 1, description: "Monthly retainer", quantity: 1, unitPrice: 5000 }] });
  const retainer = (n: string) => fields({ invoiceNumber: n, poNumber: "PO-S", subtotalMinor: 500_000, taxMinor: 0, totalMinor: 500_000, lines: [{ description: "Monthly retainer", quantity: 1, unitPrice: 5000, amountMinor: 500_000 }] });
  it("services PO cannot be billed twice: a second invoice for an already-billed amount goes to review", () => {
    const first = threeWayMatch({ fields: retainer("INV-1"), vendors: [vendor], purchaseOrders: [svcPo], receipts: [] });
    expect(first.discrepancies).toEqual([]);
    for (const reserved of [500_000, 2_500_000]) {
      const m = threeWayMatch({ fields: retainer("INV-2"), vendors: [vendor], purchaseOrders: [svcPo], receipts: [], reservedAmountByOthers: { "PO-S:1": reserved } });
      expect(m.discrepancies.map((d) => d.code)).toContain("amount_over_po");
      expect(route({ match: m, totalMinor: 500_000, confidence: conf }).decision).toBe("NEEDS_REVIEW");
    }
  });
  it("services PO can be billed in parts up to its amount", () => {
    const half = fields({ invoiceNumber: "INV-3", poNumber: "PO-S", subtotalMinor: 250_000, taxMinor: 0, totalMinor: 250_000, lines: [{ description: "Monthly retainer", quantity: 1, unitPrice: 2500, amountMinor: 250_000 }] });
    expect(threeWayMatch({ fields: half, vendors: [vendor], purchaseOrders: [svcPo], receipts: [], reservedAmountByOthers: { "PO-S:1": 250_000 } }).discrepancies).toEqual([]);
  });
  it("goods: billed quantity plus quantities billed by others cannot exceed the ordered quantity", () => {
    // Over-delivery was received (12 of 10 ordered); billing 10 more after 5 were billed elsewhere exceeds the order.
    const m = threeWayMatch(input({ receipts: [gr(20, 40)], reservedByOthers: { "PO-1:1": 5 } }));
    expect(m.discrepancies.map((d) => d.code)).toContain("qty_over_ordered");
  });
  it("invoice with zero extracted lines does not auto-approve against a PO", () => {
    const noLines = fields({ poNumber: "PO-1", lines: [], subtotalMinor: 950_000, taxMinor: 0, totalMinor: 950_000 });
    const small = po({ lines: [{ lineNo: 1, description: "Brake pads trailer axle set", quantity: 10, unitPrice: 50 }], taxRate: null });
    const m = threeWayMatch({ fields: noLines, vendors: [vendor], purchaseOrders: [small], receipts: [] });
    expect(m.discrepancies.map((d) => d.code)).toContain("lines_missing");
    expect(m.discrepancies.map((d) => d.code)).toContain("amount_over_po");
    expect(route({ match: m, totalMinor: 950_000, confidence: conf }).decision).toBe("NEEDS_REVIEW");
  });
  it("property: any auto-approved invoice has subtotal within the PO value not yet billed (seeded random cases)", () => {
    let s = 12345;
    const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
    let autos = 0;
    for (let k = 0; k < 400; k++) {
      const qty = 1 + Math.floor(rnd() * 10), unit = 10 + Math.floor(rnd() * 90);
      const p = po({ poNumber: "PO-P", kind: rnd() < 0.5 ? "services" : "goods", taxRate: null, lines: [{ lineNo: 1, description: "Brake pads trailer axle set", quantity: qty, unitPrice: unit }] });
      const billedQty = 1 + Math.floor(rnd() * 12);
      const amount = Math.round(billedQty * unit * (0.9 + rnd() * 0.2) * 100);
      const lines = rnd() < 0.15 ? [] : [{ description: "Brake pads, trailer axle set", quantity: billedQty, unitPrice: unit, amountMinor: amount }];
      const f = fields({ poNumber: "PO-P", lines, subtotalMinor: amount, taxMinor: 0, totalMinor: amount });
      const reservedAmt = rnd() < 0.5 ? Math.floor(rnd() * qty * unit * 100) : 0;
      const reservedQty = p.kind === "goods" ? Math.floor(rnd() * qty) : 0;
      const m = threeWayMatch({ fields: f, vendors: [vendor], purchaseOrders: [p], receipts: [{ grNumber: "G", poNumber: "PO-P", receivedAt: "2026-01-01", lines: [{ poLineNo: 1, quantityReceived: qty }] }], reservedByOthers: { "PO-P:1": reservedQty }, reservedAmountByOthers: { "PO-P:1": reservedAmt } });
      if (route({ match: m, totalMinor: amount, confidence: conf }).decision !== "AUTO_APPROVE") continue;
      autos++;
      const poValue = qty * unit * 100;
      const tol = Math.max(Math.round(poValue * DEFAULT_MATCH_POLICY.priceTolerancePct), DEFAULT_MATCH_POLICY.priceToleranceAbsMinor);
      expect(amount).toBeLessThanOrEqual(poValue - reservedAmt + tol);
    }
    expect(autos).toBeGreaterThan(10); // the property is not vacuous
  });
});

describe("vendor and PO identity (regressions)", () => {
  const mk = (name: string, id: string): Vendor => ({ vendorId: id, name, aliases: [], taxId: null, qboVendorId: id, currency: "EUR" });
  it("fuzzy vendor match is on whole tokens, not substrings", () => {
    expect(vendorNamesMatch("AB Ltd", "Fabrikam Inc")).toBe(false);
    expect(vendorNamesMatch("Co-op", "Cooper Industries")).toBe(false);
    expect(vendorNamesMatch("Acme", "Acme Holdings Fraud LLC")).toBe(false);
    expect(vendorNamesMatch("Nordhafen Workshop", "Nordhafen Workshop Supplies")).toBe(true);
  });
  it("a vendor resolved only by a fuzzy name goes to review", () => {
    const m = threeWayMatch(input({ fields: fields({ vendorName: "Nordhafen Workshop Supplies Hamburg" }) }));
    expect(m.vendorId).toBe("V1");
    expect(m.discrepancies.map((d) => d.code)).toEqual(["vendor_fuzzy"]);
  });
  it("two fuzzy candidates are ambiguous, not first-in-list", () => {
    const a = mk("Nordhafen Workshop Supplies North", "VA"), b = mk("Nordhafen Workshop Supplies South", "VB");
    const m = threeWayMatch(input({ vendors: [a, b], fields: fields({ vendorName: "Nordhafen Workshop Supplies" }) }));
    expect(m.vendorId).toBeNull();
    expect(m.discrepancies.map((d) => d.code)).toContain("vendor_ambiguous");
  });
  it("a printed PO number that does not exist is not silently replaced by another PO", () => {
    const m = threeWayMatch(input({ fields: fields({ poNumber: "PO-999" }) }));
    expect(m.discrepancies.map((d) => d.code)).toContain("po_reference_unknown");
  });
  it("two equally good POs are ambiguous", () => {
    const m = threeWayMatch(input({ purchaseOrders: [po({ poNumber: "PO-A" }), po({ poNumber: "PO-B" })], receipts: [] }));
    expect(m.discrepancies.map((d) => d.code)).toContain("po_ambiguous");
  });
  it("possible duplicate (same vendor, amount and date, different number) goes to review", () => {
    const m = threeWayMatch(input({ possibleDuplicates: [{ invoiceId: 7, invoiceNumber: "IN0089226" }] }));
    expect(m.discrepancies.map((d) => d.code)).toEqual(["possible_duplicate"]);
    expect(route({ match: m, totalMinor: 357000, confidence: conf }).decision).toBe("NEEDS_REVIEW");
  });
});

describe("tolerance boundaries", () => {
  const withPrice = (unit: number) => input({ purchaseOrders: [po({ lines: [{ lineNo: 1, description: "Brake pads trailer axle set", quantity: 10, unitPrice: unit }, po().lines[1]!] })] });
  // Line 1 is billed at 1,000.00; tolerance is max(2% of expected, 1.00).
  it.each([[98.1, []], [97.9, ["price_over_tolerance"]]])("PO unit %s -> %j", (unit, expected) => {
    expect(codes(withPrice(unit as number))).toEqual(expected);
  });
  it("exactly at the tolerance passes; one cent over is flagged", () => {
    // expected 980.39 -> tolerance round(19.6078) = 19.61; billed 1000.00 = expected + 19.61.
    const at = input({ purchaseOrders: [po({ lines: [{ lineNo: 1, description: "Brake pads trailer axle set", quantity: 1, unitPrice: 980.39 }, po().lines[1]!] })], fields: fields({ lines: [{ description: "Brake pads, trailer axle set", quantity: 1, unitPrice: 1000, amountMinor: 100000 }, fields().lines[1]!] }), receipts: [{ grNumber: "G", poNumber: "PO-1", receivedAt: "2026-01-01", lines: [{ poLineNo: 1, quantityReceived: 1 }, { poLineNo: 2, quantityReceived: 40 }] }] });
    expect(codes(at)).toEqual([]);
    const over = { ...at, fields: fields({ subtotalMinor: 300001, totalMinor: 357001, lines: [{ description: "Brake pads, trailer axle set", quantity: 1, unitPrice: 1000.01, amountMinor: 100001 }, fields().lines[1]!] }) };
    expect(codes(over)).toEqual(["price_over_tolerance"]);
  });
});

describe("auto-approval cap in the policy currency", () => {
  const m = () => threeWayMatch(input());
  const policy = { version: "t", minFieldConfidence: 0.9, autoApproveCapMinor: 1_000_000, autoApproveEnabled: true };
  it("converts the invoice total with the reference rate before comparing with the USD cap", () => {
    expect(route({ match: m(), totalMinor: 5_000_000, currency: "NAD", fxRates: { "USD/NAD": 18.4 }, confidence: conf }, policy).decision).toBe("AUTO_APPROVE");
    expect(route({ match: m(), totalMinor: 2_000_000, currency: "JPY", fxRates: { "USD/JPY": 150 }, confidence: conf }, policy).decision).toBe("NEEDS_REVIEW");
  });
  it("without a reference rate a foreign-currency invoice is not auto-approved", () => {
    expect(route({ match: m(), totalMinor: 357000, currency: "EUR", fxRates: {}, confidence: conf }, policy).decision).toBe("NEEDS_REVIEW");
  });
});

describe("FX conversion confuses source and destination minor units (review 2026-12, r3)", () => {
  // Lines and PO in USD (2 decimals); payable in JPY (0 decimals) or BHD (3 decimals).
  const usdPo = po({ currency: "USD", taxRate: null, kind: "services", lines: [{ lineNo: 1, description: "Calibration service", quantity: 1, unitPrice: 100 }] });
  const line = { description: "Calibration service", quantity: 1, unitPrice: 100, amountMinor: 10_000 }; // 100.00 USD
  const cases = [
    { ccy: "JPY", rate: 150, subtotal: 15_000 }, // 15,000 yen, not 1,500,000
    { ccy: "BHD", rate: 0.376, subtotal: 37_600 }, // 37.600 BHD in fils
  ];
  for (const c of cases) {
    it(`USD lines payable in ${c.ccy}: matched after conversion with no arithmetic or price finding`, () => {
      const f = fields({ currency: c.ccy, lineCurrency: "USD", fxBase: "USD", exchangeRate: c.rate, subtotalMinor: c.subtotal, taxMinor: 0, totalMinor: c.subtotal, lines: [line] });
      const m = threeWayMatch({ fields: f, vendors: [{ ...vendor, currency: c.ccy }], purchaseOrders: [usdPo], receipts: [], fxRates: { [`USD/${c.ccy}`]: c.rate } });
      expect(m.discrepancies).toEqual([]);
    });
  }
  it("finding amounts are major units of the payable currency (JPY has no decimals)", () => {
    const f = fields({ currency: "JPY", subtotalMinor: 15_000, taxMinor: 0, totalMinor: 16_000, lines: [{ ...line, amountMinor: 15_000 }] });
    const m = threeWayMatch({ fields: f, vendors: [{ ...vendor, currency: "JPY" }], purchaseOrders: [], receipts: [] });
    const a = m.discrepancies.find((d) => d.code === "arithmetic_mismatch")!;
    expect(a.facts).toMatchObject({ computedTotal: 15_000, total: 16_000, difference: 1_000 });
  });
});
