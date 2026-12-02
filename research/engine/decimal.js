// Exact integer arithmetic and decimal-text conversion (QUANT_METHODOLOGY §1
// principles 5 and 6, §2.4 payout conversion, §3.5 price truncation, §5.3
// notional, §6.2 conversion of Polymarket's figures).
//
// Money and shares are BigInt micro units inside the engine. Nothing here uses a
// float for an amount: a decimal is read from its text (a JS number is first
// turned into its shortest round-trip text, which is what `String(n)` gives).

export const ONE = 1_000_000n;

// floor(a / b) for BigInt of any sign (BigInt division truncates toward zero).
export function floorDiv(a, b) {
  if (b === 0n) throw new RangeError("division by zero");
  const q = a / b;
  return (a % b !== 0n) && ((a < 0n) !== (b < 0n)) ? q - 1n : q;
}

// val(shares, p) = floor(shares × p / ONE): the one valuation function (§1.6).
export const val = (shares, price) => floorDiv(shares * price, ONE);

export const bmin = (a, b) => (a < b ? a : b);
export const babs = a => (a < 0n ? -a : a);

// An integer column value (number, bigint or null) -> BigInt or null. A value
// that is not an integer is a malformed input and stops the run: guessing a
// rounding would invent a number.
export function big(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === "bigint") return v;
  if (typeof v === "number" && Number.isInteger(v)) return BigInt(v);
  throw new TypeError(`expected an integer micro amount, got ${typeof v}`);
}

// BigInt -> output value. Safe integers become numbers; anything beyond
// ±(2^53 - 1) stays a BigInt so that no digit is ever lost. A caller that
// serialises the output must handle BigInt (JSON.stringify refuses it, which is
// the intended failure: a rounded amount would be silently wrong).
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
export function out(v) {
  if (v === null || v === undefined) return null;
  if (typeof v !== "bigint") return v;
  return v <= MAX_SAFE && v >= -MAX_SAFE ? Number(v) : v;
}

// Ratio of two BigInts as a float (the only floats the engine emits, §5.4).
export function ratio(a, b) {
  if (a === null || b === null || b === 0n) return null;
  return Number(a) / Number(b);
}

// Decimal text -> { neg, digits: BigInt, scale } meaning (-1)^neg × digits / 10^scale.
// Accepts a plain decimal or exponent form; a JS number is read through its
// shortest round-trip text. Returns null for anything that is not a decimal.
const DEC = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/;
export function parseDecimal(v) {
  let s;
  if (typeof v === "number") {
    if (!Number.isFinite(v)) return null;
    s = String(v);
  } else if (typeof v === "string") {
    s = v.trim();
  } else {
    return null;
  }
  const m = DEC.exec(s);
  if (!m || (m[2] === "" && (m[3] ?? "") === "")) return null;
  const intPart = m[2] || "0";
  const frac = m[3] ?? "";
  const exp = m[4] ? Number(m[4]) : 0;
  if (!Number.isSafeInteger(exp) || Math.abs(exp) > 400) return null;
  let digits = BigInt(intPart + frac);
  let scale = frac.length - exp;
  if (scale < 0) {
    digits *= 10n ** BigInt(-scale);
    scale = 0;
  }
  return { neg: m[1] === "-" && digits !== 0n, digits, scale };
}

// Decimal -> micro units, with how the digits beyond the sixth were handled.
//   mode "exact": null unless the value is a whole number of micro units
//   mode "trunc": digits beyond the sixth dropped (toward zero)
//   mode "half_up": rounded half away from zero
// -> { micro: BigInt, exact: boolean } or null when not a decimal (or not exact in "exact" mode)
export function toMicro(v, mode) {
  const d = parseDecimal(v);
  if (d === null) return null;
  const sign = d.neg ? -1n : 1n;
  if (d.scale <= 6) return { micro: sign * d.digits * 10n ** BigInt(6 - d.scale), exact: true };
  const div = 10n ** BigInt(d.scale - 6);
  const q = d.digits / div;
  const r = d.digits % div;
  if (r === 0n) return { micro: sign * q, exact: true };
  if (mode === "exact") return null;
  if (mode === "trunc") return { micro: sign * q, exact: false };
  return { micro: sign * (r * 2n >= div ? q + 1n : q), exact: false };
}

// round_half_up(q × price) for q micro-shares and a decimal price: micro-USD (§5.3).
// -> BigInt, or null when the price is not a non-negative decimal.
export function notionalHalfUp(q, price) {
  const d = parseDecimal(price);
  return d === null ? null : notionalFromParts(q, d);
}

// The same, from an already parsed decimal (parseDecimal's result).
export function notionalFromParts(q, d) {
  if (d.neg) return null;
  const num = q * d.digits;
  const div = d.div ?? (d.div = 10n ** BigInt(d.scale));
  const base = floorDiv(num, div);
  const rem = num - base * div;
  return rem * 2n >= div ? base + 1n : base;
}
