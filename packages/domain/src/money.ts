// Money is stored as integer minor units (cents) so ledger comparisons are exact.
// Floats are only used for quantities and unit prices, which are compared with tolerances.

const MINOR_UNITS = new Map<string, number>();

/** ISO 4217 minor units (USD 2, JPY 0, KWD 3) from the runtime's currency data; 2 for codes it does not know. */
export function minorUnits(currency: string): number {
  const c = currency.toUpperCase();
  let d = MINOR_UNITS.get(c);
  if (d === undefined) {
    try {
      d = new Intl.NumberFormat("en", { style: "currency", currency: c }).resolvedOptions().maximumFractionDigits ?? 2;
    } catch {
      d = 2;
    }
    MINOR_UNITS.set(c, d);
  }
  return d;
}

/** Convert a major-unit number (e.g. 12.34) to integer minor units, rounding half away from zero. */
export function toMinor(amount: number, currency = "USD"): number {
  const factor = 10 ** minorUnits(currency);
  const scaled = amount * factor;
  // Guard against binary float noise such as 1.005 * 100 = 100.49999999999999.
  const rounded = Math.sign(scaled) * Math.round(Math.abs(scaled) + 1e-7);
  return rounded === 0 ? 0 : rounded;
}

export function fromMinor(minor: number, currency = "USD"): number {
  const factor = 10 ** minorUnits(currency);
  return minor / factor;
}

/**
 * Convert minor units of `from` into minor units of `to` at `rate` (1 from = rate to). Both exponents matter:
 * 10,000 USD cents at 150 JPY/USD is 15,000 yen, not 1,500,000.
 */
export function convertMinor(minor: number, from: string, to: string, rate: number): number {
  return toMinor(fromMinor(minor, from) * rate, to);
}

/** Re-express an amount read in one currency's minor units in another's, same major value (no rate). */
export function rescaleMinor(minor: number, from: string, to: string): number {
  return convertMinor(minor, from, to, 1);
}

export function formatMoney(minor: number, currency = "USD"): string {
  const digits = minorUnits(currency);
  const v = fromMinor(minor, currency);
  return `${currency} ${v.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
}

/**
 * Parse an amount string printed on an invoice. Handles "1,234.56", "1.234,56", "1 234,56", "$ 889,20",
 * "(12.00)", "-12.00", "12.00-", "12.00 CR". Returns a major-unit number or null.
 */
export function parseAmount(raw: string | number | null | undefined): number | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : null;
  let s = raw.trim();
  if (!s) return null;
  let negative = false;
  if (/^\(.*\)$/.test(s)) {
    negative = true;
    s = s.slice(1, -1);
  }
  if (/\bCR\b/i.test(s) || /-\s*$/.test(s) || /^\s*-/.test(s) || /^[A-Z$€£R]{0,3}\s*-/.test(s)) negative = true;
  s = s.replace(/\bCR\b/gi, "").replace(/[^\d.,\s']/g, "").trim();
  s = s.replace(/[\s']/g, "");
  if (!s || !/\d/.test(s)) return null;
  const lastDot = s.lastIndexOf(".");
  const lastComma = s.lastIndexOf(",");
  let normalized: string;
  if (lastDot >= 0 && lastComma >= 0) {
    // Whichever separator comes last is the decimal separator.
    normalized = lastComma > lastDot ? s.replace(/\./g, "").replace(",", ".") : s.replace(/,/g, "");
  } else if (lastComma >= 0) {
    const decimals = s.length - lastComma - 1;
    const commas = (s.match(/,/g) ?? []).length;
    // "889,20" -> decimal comma; "1,234" -> thousands separator; "1,234,567" -> thousands.
    normalized = commas === 1 && decimals !== 3 ? s.replace(",", ".") : s.replace(/,/g, "");
  } else if (lastDot >= 0) {
    // A single dot is read as a decimal point ("1.234" is ambiguous; invoices with EU thousands dots
    // almost always also print a decimal comma, handled above). Several dots are thousands separators.
    const dots = (s.match(/\./g) ?? []).length;
    normalized = dots > 1 ? s.replace(/\./g, "") : s;
  } else {
    normalized = s;
  }
  const v = Number(normalized);
  if (!Number.isFinite(v)) return null;
  return negative ? -v : v;
}
