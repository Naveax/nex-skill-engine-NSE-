# Tokonom Wave 8 gates

Research only, no runtime changes. Start with shadow accounting and replay. Do not sum compression percentages or confuse bytes, input tokens, residual context, cache-discounted cost, reader-only cost, throughput and solved task cost.

1. **G0 fidelity**: immutable raw reference; protect user instructions, code symbols, exact values, errors, provenance and safety. Re-expand exact content. Untrusted retrieval never becomes instruction. Tenant/project/revision scoped cache. Do not promote unverified memory.
2. **G1 meter**: provider-specific input/cache-write/cache-read/output/reasoning usage, tool schemas/results, embeddings, summarization, retries, index build/storage, latency and all fallback; per-turn stock and cumulative flow separated. Reconcile actual provider bill.
3. **G2 replay**: same model/version, tokenizer and sampling, fixed task/query set, matched time and tool budgets; cold/warm cache, short/long tasks, no-memory, full-history, strong BM25/hybrid, equal-length placebo, random and relevant examples. Track task completion, exact evidence, hallucination, stale decisions, P50/P95 latency, total cost per successful task.
4. **G3 stage**: shadow candidate selection → deterministic lossless tool/schema compaction → bounded graph/document retrieval → reversible selective pruning → memory lifecycle. Deep compression or learned prompt representations only as separate opt-in experiments. Measure marginal net gains at each stage and combinations; interaction effects matter.
5. **G4 fail-closed**: reject if protected-data loss, wrong source, unauthorized access, stale decision, parser regression, quality below accepted margin, provider cost regression or unbounded latency. Adversarial, crash and replay tests. Budget expiry returns explicit incomplete response. No deployment automatically.
6. **G5 admission**: preregister thresholds with actual baseline owner; no numerical savings guarantee. License and dataset revisions verified independently; archived/unknown-license repositories are reference-only. Do not vendor or execute untrusted code from these sources.

Suggested metric: net savings = 1 - (baseline-comparable optimized full cost / baseline full cost). For token efficiency report separate provider categories and successful-task denominators. All benchmark tests NOT_RUN.
