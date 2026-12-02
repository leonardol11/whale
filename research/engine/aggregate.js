// Aggregates under QUANT_METHODOLOGY §1 principle 2 (D-35, D-42): a sum over a
// set of inputs adds the non-null ones and always knows how many inputs it had
// and how many were null. Its value is null whenever it has no non-null input,
// including when it had no input at all. Counts are never null.

export class Agg {
  constructor() {
    this.sum = 0n;
    this.n = 0;
    this.nNull = 0;
  }

  add(v) {
    this.n++;
    if (v === null || v === undefined) this.nNull++;
    else this.sum += v;
    return this;
  }

  get value() {
    return this.n - this.nNull > 0 ? this.sum : null;
  }
}

// Sum of the non-null components; null if every component is null (§5.2
// trading_pnl and net_pnl).
export function sumComponents(...parts) {
  let any = false;
  let s = 0n;
  for (const p of parts) {
    if (p === null || p === undefined) continue;
    any = true;
    s += p;
  }
  return any ? s : null;
}

// Aggregate of one field over a list (null-aware).
export function aggOf(items, f) {
  const a = new Agg();
  for (const it of items) a.add(f(it));
  return a;
}
