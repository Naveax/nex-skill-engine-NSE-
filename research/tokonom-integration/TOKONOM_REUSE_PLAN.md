# Tokonom reuse plan — checkpoint

Baseline imported snapshot: `41f662796f8e295d01503eb083c4781390fd233e`. 44 target files fetched, Git blob identity independently matched 44/44. The import is not the full original source tree; source identity documents report different original delivery commits and must not be equated with NSE import SHA. No historical test suite re-run.

| Feature | Decision | Required integration guard |
|---|---|---|
| context selection | KEEP | NSE must bind source snapshot and capability identity. |
| targeted read | EXTEND | Add AST/symbol slices for files; preserve tab/origin/revision check. |
| read coalescer | REUSE | Share scoped inflight reads, not writes. |
| failure memory | KEEP | Only deterministic, classified failures; do not suppress evidence-required retry. |
| negative cache | EXTEND | Add provenance/revision/test environment invalidation. |
| persistent memory ownership | EXTEND | Separate private runtime memory from public corpus. |
| read recipes | REUSE | Extend typed read workflow IR, avoid arbitrary shell. |
| recipe exchange | KEEP | Use signed artifact provenance; no transfer of credentials. |
| budget guard | KEEP | NSE calls existing budget/settlement authority; $0.30 daily incremental ceiling is not approval to spend. |
| completion gate | KEEP | Verification engine supplies immutable scoped evidence, not trusted boolean from skill. |
| retry protection | KEEP | No automatic fallback after unconfirmed side effect. |
| duplicate send prevention | KEEP | Transaction journal with request digest and generation. |
| local decision | REUSE | Route approved exact workflows before model calls. |
| v7 runtime | KEEP | Adapter boundary; no implicit activation. |
| v8 policy | KEEP | No conflation of subscription, quota and invoice. |
| V9 runtime | KEEP | Shadow first, feature flags and fallback. |
| templates | EXTEND | Expand to signed, deterministic template registry with verification. |
| parametric templates | BENCHMARK_REQUIRED | Compare exact task coverage vs Cookiecutter/Copier patterns. |
| solution library | EXTEND | Require current source hash, input contract, tests and license. |
| adaptive core | KEEP | Only one authoritative router. |
| context retrieval | EXTEND | Benchmark FTS5/Tantivy plus optional local vector reranking. |
| model routing | KEEP | Skill selection distinct from model choice. |
| cost ledger | KEEP | Reconcile provider bill and cached token fields, include failed calls. |
| feature flags | KEEP | Versioned per tenant and safe fallback. |
| context engine | EXTEND | Structural index and commit-scoped graph. |
| mechanical fixes | EXTEND | AST transform and test-gated patch approval. |
| model budget plan | KEEP | Keep paid fallback disabled unless separately approved. |
| tool output | BENCHMARK_REQUIRED | RTK-like filters as reversible optional comparator. |
| safe degradation / shadow / fallback | KEEP | Fail closed on permissions; baseline fallback only if no duplicate side effects. |

## Historical evidence, not new tests
- NEX report: 398/398 full tests (98 V9 included), 56/56 V9 policy parity, joint adapter W01–W12 12/12 in isolated harness. NEX-boundary 12/12 is separate, not another joint pass.
- Router report: 521/521 full tests (14 V9 focused included), policy parity 310/310, Tokonom plugin 60/60, CI 15 pass/1 skip. Joint W 12/12 references same scenario chain; do not add counts across duplicate suites.
- NEX benchmark: 20 independent local tasks/variant, fake provider; cold and warm V8/V9 both dispatched 20/20, no actual cost or token data. V9 shadow mode. Router: 20 independent acceptance tasks + two intentional failures, 24 total catalog tasks; local fixture, no real provider.
- Real provider usage, invoice, savings, live account/browser, two physical PCs, independent QA and paid pilot: UNKNOWN or NOT_RUN. No live activation or paid experiment authorized.

Evidence: [NEX TEST_RESULTS](https://github.com/Naveax/nex-skill-engine-NSE-/blob/41f662796f8e295d01503eb083c4781390fd233e/tokonom-copilot-istegi/reference-v9/nex/TEST_RESULTS.json), [NEX BENCHMARK](https://github.com/Naveax/nex-skill-engine-NSE-/blob/41f662796f8e295d01503eb083c4781390fd233e/tokonom-copilot-istegi/reference-v9/nex/BENCHMARK.json), [Router TEST_RESULTS](https://github.com/Naveax/nex-skill-engine-NSE-/blob/41f662796f8e295d01503eb083c4781390fd233e/tokonom-copilot-istegi/reference-v9/router/TEST_RESULTS.json), [Router BENCHMARK](https://github.com/Naveax/nex-skill-engine-NSE-/blob/41f662796f8e295d01503eb083c4781390fd233e/tokonom-copilot-istegi/reference-v9/router/BENCHMARK.json). See evidence/tokonom_fetch.json.
