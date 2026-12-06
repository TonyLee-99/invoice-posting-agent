// Bill payload construction (no database).
import { describe, expect, it } from "vitest";
import { simInvoice } from "../src/harness.ts";
import { buildBill } from "../src/payload.ts";

describe("FX conversion confuses source and destination minor units (review 2026-12, r3): Bill payload", () => {
  for (const c of [{ ccy: "JPY", rate: 150, total: 15_000, amount: 15_000 }, { ccy: "BHD", rate: 0.376, total: 37_600, amount: 37.6 }]) {
    it(`USD lines on a ${c.ccy} invoice post as ${c.ccy} lines with no balancing adjustment`, () => {
      const f = { ...simInvoice(1), currency: c.ccy, lineCurrency: "USD", fxBase: "USD", exchangeRate: c.rate, subtotalMinor: c.total, taxMinor: 0, totalMinor: c.total, lines: [{ description: "Calibration", quantity: 1, unitPrice: 100, amountMinor: 10_000 }] };
      const { bill } = buildBill(f, { qboVendorId: "56", requestId: "r" });
      expect(bill.Line.map((l) => l.Amount)).toEqual([c.amount]);
      expect(bill.Line.some((l) => (l.Description ?? "").startsWith("Adjustment"))).toBe(false);
    });
  }
});
