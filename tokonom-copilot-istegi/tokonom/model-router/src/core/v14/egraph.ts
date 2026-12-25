/**
 * V14 WP516 research-only prototype: bounded e-graph equality saturation on small arithmetic
 * transform-plan expressions. No production engine is created; general semantic proof is not
 * claimed (only enumerated-sample semantic equivalence). Identity/constant-folding/double-negation
 * rewrites are saturated with a hard iteration/node bound and cycle-safe extraction.
 */
export interface ExprLike { op: "var" | "const" | "add" | "mul" | "neg"; args?: ExprLike[]; value?: number | string }
interface ENode { op: string; args: number[]; value?: number | string }
export interface EGraphResearchCase { name: string; before: ExprLike; afterExpr: string; costBefore: number; costAfter: number; semanticallyEquivalent: boolean; eclasses: number; nodes: number; unions: number; iterations: number }

class BoundedEGraph {
  private hashcons = new Map<string, number>();
  private classes = new Map<number, { enodes: ENode[] }>();
  private parent: number[] = [];
  unions = 0; nodes = 0;
  find(id: number): number { while (this.parent[id] !== id) { this.parent[id] = this.parent[this.parent[id]]; id = this.parent[id]; } return id; }
  private makeSet(): number { const id = this.parent.length; this.parent.push(id); this.classes.set(id, { enodes: [] }); return id; }
  activeClasses(): number { return Array.from(this.classes.keys()).filter((id) => this.find(id) === id).length; }
  add(op: string, args: number[], value?: number | string): number {
    const cargs = args.map((a) => this.find(a));
    const key = op === "const" ? `const:${value}` : op === "var" ? `var:${value}` : `${op}(${cargs.join(",")})`;
    const existing = this.hashcons.get(key); if (existing !== undefined) return this.find(existing);
    const id = this.makeSet(); this.hashcons.set(key, id);
    this.classes.get(id)!.enodes.push({ op, args: cargs, ...(value !== undefined ? { value } : {}) }); this.nodes++;
    return id;
  }
  union(a: number, b: number): boolean { a = this.find(a); b = this.find(b); if (a === b) return false; this.parent[b] = a; this.classes.get(a)!.enodes.push(...(this.classes.get(b)?.enodes ?? [])); this.classes.delete(b); this.unions++; return true; }
  enodesOf(id: number): ENode[] { return this.classes.get(this.find(id))?.enodes ?? []; }
  extract(id: number, memo = new Map<number, { expr: string; cost: number }>(), visiting = new Set<number>()): { expr: string; cost: number } {
    const r = this.find(id); const cached = memo.get(r); if (cached) return cached;
    if (visiting.has(r)) return { expr: "?", cost: 1e9 };
    visiting.add(r); let best: { expr: string; cost: number } | null = null;
    for (const n of this.enodesOf(r)) {
      let expr: string; let cost: number;
      if (n.op === "const") { expr = String(n.value); cost = 1; }
      else if (n.op === "var") { expr = String(n.value); cost = 1; }
      else { const parts = n.args.map((a) => this.extract(a, memo, visiting)); if (parts.some((p) => p.cost >= 1e9)) continue; expr = n.args.length === 2 ? `(${parts[0].expr} ${n.op} ${parts[1].expr})` : `${n.op}(${parts[0].expr})`; cost = 1 + parts.reduce((a, p) => a + p.cost, 0); }
      if (!best || cost < best.cost || (cost === best.cost && expr.length < best.expr.length)) best = { expr, cost };
    }
    visiting.delete(r); const res = best ?? { expr: "?", cost: 1e9 }; memo.set(r, res); return res;
  }
}
function buildExpr(g: BoundedEGraph, e: ExprLike): number {
  if (e.op === "var") return g.add("var", [], String(e.value));
  if (e.op === "const") return g.add("const", [], Number(e.value));
  if (e.op === "neg") return g.add("neg", [buildExpr(g, e.args![0])]);
  if (e.op === "add") return g.add("+", [buildExpr(g, e.args![0]), buildExpr(g, e.args![1])]);
  return g.add("*", [buildExpr(g, e.args![0]), buildExpr(g, e.args![1])]);
}
function evalExpr(e: ExprLike, env: Record<string, number>): number {
  if (e.op === "var") return env[String(e.value)] ?? 0; if (e.op === "const") return Number(e.value);
  if (e.op === "neg") return -evalExpr(e.args![0], env);
  if (e.op === "add") return evalExpr(e.args![0], env) + evalExpr(e.args![1], env); return evalExpr(e.args![0], env) * evalExpr(e.args![1], env);
}
function evalString(s: string, env: Record<string, number>): number {
  let i = 0; const ws = () => { while (s[i] === " ") i++; };
  const parseExpr = (): number => { ws(); let v = parseTerm(); ws(); while (s[i] === "+" || s[i] === "-") { const op = s[i++]; const r = parseTerm(); v = op === "+" ? v + r : v - r; ws(); } return v; };
  const parseTerm = (): number => { ws(); let v = parseUnary(); ws(); while (s[i] === "*") { i++; const r = parseUnary(); v = v * r; ws(); } return v; };
  const parseUnary = (): number => { ws(); if (s[i] === "-") { i++; return -parseUnary(); } if (s[i] === "(") { i++; const v = parseExpr(); ws(); if (s[i] === ")") i++; return v; } if (/[0-9]/.test(s[i])) { let n = ""; while (i < s.length && /[0-9]/.test(s[i])) n += s[i++]; return Number(n); } if (/[a-z]/i.test(s[i])) { let n = ""; while (i < s.length && /[a-z]/i.test(s[i])) n += s[i++]; return env[n] ?? 0; } return NaN; };
  return parseExpr();
}
function saturate(g: BoundedEGraph, maxIterations = 10, maxNodes = 400): number {
  let iter = 0;
  for (iter = 1; iter <= maxIterations; iter++) {
    if (g.nodes > maxNodes) break;
    let changed = false;
    const rootIds = Array.from(new Set(Array.from({ length: g["parent"].length }, (_, i) => i).map((i) => g.find(i)))).filter((id) => g["classes"].has(id));
    for (const cid of rootIds) {
      const nodes = [...g.enodesOf(cid)];
      for (const n of nodes) {
        const [a, b] = n.args;
        if (n.op === "+") {
          for (const [x, y] of [[a, b], [b, a]]) if (g.enodesOf(y).some((y2) => y2.op === "const" && y2.value === 0)) changed = g.union(x, cid) || changed;
          const ca = g.enodesOf(a).find((x) => x.op === "const"), cb = g.enodesOf(b).find((x) => x.op === "const");
          if (ca && cb) changed = g.union(cid, g.add("const", [], Number(ca.value) + Number(cb.value))) || changed;
        } else if (n.op === "*") {
          for (const [x, y] of [[a, b], [b, a]]) { const ys = g.enodesOf(y); if (ys.some((y2) => y2.op === "const" && y2.value === 1)) changed = g.union(x, cid) || changed; if (ys.some((y2) => y2.op === "const" && y2.value === 0)) changed = g.union(y, cid) || changed; }
          const ca = g.enodesOf(a).find((x) => x.op === "const"), cb = g.enodesOf(b).find((x) => x.op === "const");
          if (ca && cb) changed = g.union(cid, g.add("const", [], Number(ca.value) * Number(cb.value))) || changed;
        } else if (n.op === "neg") {
          for (const an of g.enodesOf(n.args[0])) if (an.op === "neg") changed = g.union(cid, an.args[0]) || changed;
        }
      }
    }
    if (!changed) break;
  }
  return iter;
}
export function runEqualitySaturationResearch(): { cases: EGraphResearchCase[]; note: string } {
  const cases: EGraphResearchCase[] = [];
  const defs: Array<{ name: string; expr: ExprLike; samples: Array<Record<string, number>> }> = [
    { name: "(x + 0) * 1", expr: { op: "mul", args: [{ op: "add", args: [{ op: "var", value: "x" }, { op: "const", value: 0 }] }, { op: "const", value: 1 }] }, samples: [{ x: 0 }, { x: 1 }, { x: -3 }, { x: 7 }] },
    { name: "((x * 0) + (y * 1)) + 0", expr: { op: "add", args: [{ op: "add", args: [{ op: "mul", args: [{ op: "var", value: "x" }, { op: "const", value: 0 }] }, { op: "mul", args: [{ op: "var", value: "y" }, { op: "const", value: 1 }] }] }, { op: "const", value: 0 }] }, samples: [{ x: 2, y: 3 }, { x: 0, y: 0 }, { x: -1, y: 5 }, { x: 9, y: -2 }] },
    { name: "neg(neg(x + 0))", expr: { op: "neg", args: [{ op: "neg", args: [{ op: "add", args: [{ op: "var", value: "x" }, { op: "const", value: 0 }] }] }] }, samples: [{ x: 1 }, { x: 5 }, { x: 0 }, { x: -4 }] },
  ];
  for (const d of defs) {
    const g = new BoundedEGraph(); const root = buildExpr(g, d.expr); const beforeCost = g.extract(root).cost;
    const iterations = saturate(g); const after = g.extract(root);
    let equivalent = after.cost < 1e9;
    if (equivalent) for (const env of d.samples) { try { if (Math.abs(evalString(after.expr, env) - evalExpr(d.expr, env)) > 1e-9) { equivalent = false; break; } } catch { equivalent = false; break; } }
    cases.push({ name: d.name, before: d.expr, afterExpr: after.expr, costBefore: beforeCost, costAfter: after.cost, semanticallyEquivalent: equivalent, eclasses: g.activeClasses(), nodes: g.nodes, unions: g.unions, iterations });
  }
  return { cases, note: "Research-only bounded e-graph equality saturation prototype on deterministic transform-plan expressions; no production engine created. Semantic equivalence checked on enumerated samples; general semantic equivalence proof is NOT provided." };
}
