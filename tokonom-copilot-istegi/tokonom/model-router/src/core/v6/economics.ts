/**
 * TV6-R-1225: shared method library, billing and budget M021-M030.
 * Ported from Tokonom-V6-20261225-6e4639b1/lib/economics.mjs.
 * All amounts and rates are integer nano USD; no floating-point invoice arithmetic.
 */
export interface TokenCounts {
  input?: number;
  read?: number;
  write?: number;
  output?: number;
}

export interface TokenRates {
  input?: number;
  read?: number;
  write?: number;
  output?: number;
}

export function price(counts: TokenCounts, rates: TokenRates): number | null {
  let total = 0n;
  for (const k of ["input", "read", "write", "output"] as const) {
    const c = counts[k];
    const r = rates[k];
    if (![c, r].every((x) => typeof x === "number" && Number.isSafeInteger(x) && x >= 0)) return null;
    total += BigInt(c as number) * BigInt(r as number);
  }
  const n = (total + 999999n) / 1000000n;
  return n > BigInt(Number.MAX_SAFE_INTEGER) ? null : Number(n);
}

export function usage(input: number, cached: number, inclusive: boolean): { input: number; read: number } | null {
  return !Number.isSafeInteger(input) || !Number.isSafeInteger(cached) || cached < 0 || input < 0 || (inclusive && cached > input)
    ? null
    : { input: inclusive ? input - cached : input, read: cached };
}

export function available(
  cap: number | null | undefined,
  spent: number | null | undefined,
  held: number | null | undefined,
  uncertain: number | null | undefined,
  review: number | null | undefined,
): number {
  return [cap, spent, held, uncertain, review].every((x) => typeof x === "number" && Number.isSafeInteger(x) && x >= 0)
    ? Math.max(0, (cap as number) - (spent as number) - (held as number) - (uncertain as number) - (review as number))
    : 0;
}

export interface BillPayment {
  scope?: string | null;
  id?: string | null;
  amount: number;
}

export function dedupBill(payments: readonly BillPayment[]): number | null {
  const seen = new Map<string, number>();
  for (const p of payments) {
    if (!p.scope || !p.id || !Number.isSafeInteger(p.amount) || p.amount < 0) return null;
    const k = JSON.stringify([p.scope, p.id]);
    if (seen.has(k) && seen.get(k) !== p.amount) return null;
    seen.set(k, p.amount);
  }
  const total = [...seen.values()].reduce((a, b) => a + b, 0);
  return Number.isSafeInteger(total) ? total : null;
}

export function costPerWin(cost: number | null | undefined, accepted: readonly string[]): number | null {
  return typeof cost === "number" && Number.isFinite(cost) && accepted.length ? cost / new Set(accepted).size : null;
}

export interface SubscriptionRow {
  account?: string | null;
  plan?: string | null;
  period?: string | null;
  fee: number;
}

export function subscriptions(rows: readonly SubscriptionRow[]): number | null {
  return dedupBill(rows.map((x) => ({ scope: x.account, id: x.period && x.plan ? JSON.stringify([x.plan, x.period]) : null, amount: x.fee })));
}

export function breakUses(setup: number, saved: number, extra: number): number | null {
  return saved > extra ? Math.floor(setup / (saved - extra)) + 1 : null;
}

export function projection(spent: number, elapsed: number, days: number): number | null {
  return elapsed > 0 && elapsed <= days ? (spent * days) / elapsed : null;
}

export function pace(remaining: number, weights: readonly number[]): number[] {
  const sum = weights.reduce((a, b) => a + b, 0);
  return weights.map((w) => (sum > 0 ? Math.floor((remaining * w) / sum) : 0));
}

export function reconcile(invoice: number, ledger: number): number | null {
  return Number.isSafeInteger(invoice) && Number.isSafeInteger(ledger) ? invoice - ledger : null;
}
