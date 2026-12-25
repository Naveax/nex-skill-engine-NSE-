/**
 * V9 WP18: predeclared paired statistical quality gate (non-inferiority / superiority),
 * bootstrap confidence intervals and cost-gate evaluation. Pure deterministic functions.
 */

export interface PairedOutcome { taskId: string; a: boolean; b: boolean; aCostUsd?: number; bCostUsd?: number }

export interface PairedGateOptions {
  /** Non-inferiority margin in percentage points (B may be worse than A by at most this much). Default 5pp. */
  marginPp?: number;
  /** One-sided alpha for the CI (0.05 -> 90% one-sided / 95% two-sided normal approximation). */
  alpha?: number;
  bootstrapIterations?: number;
  seed?: number;
  /** Require B to be strictly non-worse (superiority/non-inferiority at 0pp) when true. */
  requireNonWorse?: boolean;
  /** List-price proxy savings gate in percent. */
  savingsGatePct?: number;
}

export interface PairedGateResult {
  generatedAt: string;
  n: number;
  aSolved: number;
  bSolved: number;
  aOnly: number;
  bOnly: number;
  both: number;
  neither: number;
  aPassRate: number;
  bPassRate: number;
  diffPp: number;
  ci95: [number, number];
  ciOneSidedLowerPp: number;
  mcnemarExactP: number | null;
  marginPp: number;
  nonInferiority: "PASS" | "FAIL" | "INCONCLUSIVE";
  superiority: "PASS" | "FAIL" | "INCONCLUSIVE";
  cost: {
    nWithCost: number;
    aListCostUsd: number;
    bListCostUsd: number;
    savingsPct: number | null;
    aCostPerSolvedUsd: number | null;
    bCostPerSolvedUsd: number | null;
    costGate: "PASS" | "FAIL" | "NOT_MEASURED";
    savingsGatePct: number;
  };
  realAllowanceGate: "PASS" | "FAIL" | "NOT_MEASURED";
  gates: { qualityGate: "PASS" | "FAIL" | "INCONCLUSIVE"; costGate: "PASS" | "FAIL" | "NOT_MEASURED"; realAllowanceGate: "PASS" | "FAIL" | "NOT_MEASURED"; overall: "PASS" | "FAIL" | "NOT_MEASURED" };
  notes: string[];
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function logGamma(x: number): number {
  const c = [76.18009172947146, -86.50532032941677, 24.01409824083091, -1.231739572450155, 0.1208650973866179e-2, -0.5395239384953e-5];
  let y = x; let tmp = x + 5.5;
  tmp -= (x + 0.5) * Math.log(tmp);
  let ser = 1.000000000190015;
  for (let j = 0; j < 6; j++) ser += c[j] / ++y;
  return -tmp + Math.log((2.5066282746310005 * ser) / x);
}

function binomPmf(k: number, n: number, p: number): number {
  if (k < 0 || k > n) return 0;
  const logC = logGamma(n + 1) - logGamma(k + 1) - logGamma(n - k + 1);
  return Math.exp(logC + k * Math.log(p) + (n - k) * Math.log(1 - p));
}

/** Two-sided exact McNemar test p-value using the binomial distribution on discordant pairs. */
export function exactMcNemarP(bOnly: number, aOnly: number): number | null {
  const n = aOnly + bOnly;
  if (n === 0) return null;
  const k = Math.min(aOnly, bOnly);
  let tail = 0;
  for (let i = 0; i <= k; i++) tail += binomPmf(i, n, 0.5);
  return Math.min(1, 2 * tail);
}

/** Bootstrap 95% CI for (B - A) in percentage points (positive = candidate B better than baseline A). */
export function pairedBootstrapCI(outcomes: PairedOutcome[], iterations = 4000, seed = 20261223): [number, number] {
  const n = outcomes.length;
  if (!n) return [0, 0];
  const rnd = mulberry32(seed);
  const diffs: number[] = [];
  for (let it = 0; it < iterations; it++) {
    let a = 0, b = 0;
    for (let i = 0; i < n; i++) {
      const x = outcomes[Math.floor(rnd() * n)];
      if (x.a) a += 1;
      if (x.b) b += 1;
    }
    diffs.push(((b - a) / n) * 100);
  }
  diffs.sort((x, y) => x - y);
  const lo = diffs[Math.floor(0.025 * (iterations - 1))];
  const hi = diffs[Math.floor(0.975 * (iterations - 1))];
  return [Number(lo.toFixed(3)), Number(hi.toFixed(3))];
}

export function evaluatePairedGate(outcomes: PairedOutcome[], opts: PairedGateOptions = {}): PairedGateResult {
  const marginPp = opts.marginPp ?? 5;
  const alpha = opts.alpha ?? 0.05;
  const savingsGatePct = opts.savingsGatePct ?? 90;
  const n = outcomes.length;
  const aSolved = outcomes.filter((o) => o.a).length;
  const bSolved = outcomes.filter((o) => o.b).length;
  const aOnly = outcomes.filter((o) => o.a && !o.b).length;
  const bOnly = outcomes.filter((o) => !o.a && o.b).length;
  const both = outcomes.filter((o) => o.a && o.b).length;
  const neither = outcomes.filter((o) => !o.a && !o.b).length;
  const aRate = n ? (aSolved / n) * 100 : 0;
  const bRate = n ? (bSolved / n) * 100 : 0;
  // diffPp is reported as A - B (positive means candidate B is worse); the CI and NI bound use B - A.
  const diffPp = Number((aRate - bRate).toFixed(3));
  const ci95 = pairedBootstrapCI(outcomes, opts.bootstrapIterations ?? 4000, opts.seed ?? 20261223);
  // Normal-approx one-sided 95% lower bound for d = B - A using discordant pairs (McNemar variance).
  // Non-inferiority: H0 d <= -margin rejected when lower bound > -margin. If B is better (d>0), this passes.
  const discordant = aOnly + bOnly;
  let oneSidedLower: number;
  if (!n) oneSidedLower = 0;
  else if (discordant === 0) oneSidedLower = 0;
  else {
    const meanD = (bOnly - aOnly) / n; // B - A
    const varD = Math.max(0, (discordant / n - meanD * meanD) / n);
    const z = 1.6448536269514722; // one-sided 95%
    oneSidedLower = (meanD - z * Math.sqrt(varD)) * 100;
  }
  const p = exactMcNemarP(bOnly, aOnly);
  const minN = 10;
  const nonInferiority: PairedGateResult["nonInferiority"] = n < minN ? "INCONCLUSIVE" : (oneSidedLower > -marginPp ? "PASS" : "FAIL");
  const superiority: PairedGateResult["superiority"] = n < minN ? "INCONCLUSIVE" : (ci95[0] > 0 && (p ?? 1) < alpha ? "PASS" : "FAIL");
  // Quality gate = predeclared non-inferiority: the one-sided 95% lower bound of (A-B) must stay above -marginPp.
  // Statistical superiority is reported separately; equal quality with a CI lower bound inside the margin passes.
  const qualityGate: PairedGateResult["gates"]["qualityGate"] = nonInferiority;

  const costRows = outcomes.filter((o) => typeof o.aCostUsd === "number" && typeof o.bCostUsd === "number");
  const aCost = costRows.reduce((s, o) => s + Number(o.aCostUsd ?? 0), 0);
  const bCost = costRows.reduce((s, o) => s + Number(o.bCostUsd ?? 0), 0);
  const savingsPct = aCost > 0 ? Number((((aCost - bCost) / aCost) * 100).toFixed(2)) : null;
  const costGate: PairedGateResult["gates"]["costGate"] = costRows.length === 0 ? "NOT_MEASURED" : (savingsPct !== null && savingsPct >= savingsGatePct ? "PASS" : "FAIL");
  const realAllowanceGate: PairedGateResult["realAllowanceGate"] = "NOT_MEASURED";
  const overall: PairedGateResult["gates"]["overall"] = qualityGate === "PASS" && costGate === "PASS" && String(realAllowanceGate) === "PASS" ? "PASS" : (qualityGate === "FAIL" || costGate === "FAIL" ? "FAIL" : "NOT_MEASURED");
  const notes: string[] = [
    `Predeclared non-inferiority margin ${marginPp}pp; one-sided 95% lower bound for (B-A) is ${oneSidedLower.toFixed(2)}pp (must exceed -${marginPp}pp); bootstrap 95% CI is for (B-A).`,
    "Quality gate uses paired per-task hidden-verifier outcomes. Costs are list-price proxies from measured tokens; failed attempts included.",
    "Real Go allowance gate is NOT_MEASURED unless an isolated real meter measurement exists; list-price success never satisfies the real gate.",
  ];
  if (n < minN) notes.push(`Sample size n=${n} < ${minN}: statistical gate INCONCLUSIVE.`);
  if (costRows.length < n) notes.push(`Only ${costRows.length}/${n} rows have cost on both arms; cost gate uses those paired rows.`);
  return {
    generatedAt: new Date().toISOString(), n, aSolved, bSolved, aOnly, bOnly, both, neither,
    aPassRate: Number(aRate.toFixed(2)), bPassRate: Number(bRate.toFixed(2)), diffPp, ci95, ciOneSidedLowerPp: Number(oneSidedLower.toFixed(3)),
    mcnemarExactP: p === null ? null : Number(p.toFixed(6)), marginPp, nonInferiority, superiority,
    cost: {
      nWithCost: costRows.length, aListCostUsd: Number(aCost.toFixed(6)), bListCostUsd: Number(bCost.toFixed(6)), savingsPct,
      aCostPerSolvedUsd: aSolved ? Number((aCost / aSolved).toFixed(6)) : null,
      bCostPerSolvedUsd: bSolved ? Number((bCost / bSolved).toFixed(6)) : null,
      costGate, savingsGatePct,
    },
    realAllowanceGate, gates: { qualityGate, costGate, realAllowanceGate, overall }, notes,
  };
}

export function formatPairedGateText(r: PairedGateResult): string {
  const lines: string[] = [];
  lines.push(`paired gate n=${r.n} | A ${r.aSolved}/${r.n} (${r.aPassRate}%) vs B ${r.bSolved}/${r.n} (${r.bPassRate}%) | diff A-B ${r.diffPp}pp | 95% CI for B-A [${r.ci95[0]}, ${r.ci95[1]}]`);
  lines.push(`discordant A-only=${r.aOnly} B-only=${r.bOnly} | exact McNemar p=${r.mcnemarExactP ?? "n/a"} | non-inferiority (${r.marginPp}pp)=${r.nonInferiority} | superiority=${r.superiority}`);
  lines.push(`list cost A=$${r.cost.aListCostUsd} B=$${r.cost.bListCostUsd} savings=${r.cost.savingsPct ?? "n/a"}% costGate=${r.cost.costGate} | realAllowanceGate=${r.realAllowanceGate} | overall=${r.gates.overall}`);
  for (const n of r.notes) lines.push(`note: ${n}`);
  return lines.join("\n");
}
