# A18 — NSE benchmark plan (preregistration draft, NOT_RUN)

## 1. Purpose and evaluation unit

Determine whether a local skill/capability engine reduces external API token and monetary demand per independently accepted software task while preserving security, feature scope, functional correctness and stability. The plan is not evidence of improvement. Research-only: no paid provider calls, no private production data. Tokonom's 0.30 USD/day incremental API limit is an acceptance constraint, not spend authorization.

A task is the immutable tuple of initial snapshot, specification, allowed capabilities/dependencies, test environment, hidden acceptance suite, resource ceilings and task seed. Count independent task IDs, not retries, unit tests or generated subtasks. All variants use the same task specification, tests, base snapshot, permitted effects and stop conditions. Separate true novel tasks from template-reuse candidates; label exact solution retrieval, adapted solution, new synthesis, and unsuccessful abstention. Prevent contamination by chronological/repository-level held-out splits, audit skill-derived content against hidden evaluation data, and freeze corpus snapshot before scoring.

## 2. Workloads, splits and baselines

See BENCHMARK_MATRIX.json (22 requested workload families plus explicit scaled synthetic project analogues and security stress), BASELINE_COMPARISON_PLAN.md (9 variants). Minimum pilot draft: 10 independent tasks per requested family, not duplicates; at least 3 repeated trials per nondeterministic variant/task where feasible. Begin with deterministic offline test harnesses and license-cleared public fixtures. Use sizes: small greenfield templates, medium real repositories, large multi-module/repo snapshots with migrations/CI, multi-hour long-horizon fixture. Synthetic analogues for Nexowire, Veosky, Cleaner share scale and technical constraints without copying private sources, identifiers, client data or logs. Test tasks in chronological repository splits with independent verifier.

Fixed primary experiment: same model and provider revision on exposed common harness path, same context/output caps, same time and spend ceiling; tool capabilities matched. Platform-native comparisons (Claude Code/Codex vs OpenCode) are separate ecological results where model/system harness cannot be controlled. Do not attribute model differences to NSE. All billing and model routing optional-comparison tracks separately reported after explicit permission.

Task strata:
- deterministic-safe (parameterized generation, formatting, AST refactor, schema migration generation, local test orchestration) with exact preconditions and hidden tests;
- reuse with adaptation (retrieval hit does not prove applicability or correctness);
- novel requirements, bug fixes, cross-module/security work, unknown bugs (allow correct abstention, no hiding failed tasks);
- adversarial/negative (malformed inputs, stale revisions, ambiguous task, denied capabilities, conflicting skills, budget exhausted, lost ACK, unsafe path); success means correctly denied or reconciled plus preserved state where specified.

## 3. Protocol, evidence, and isolation

- Pin repository commit, task ID + seed, tools/build flags, agent/harness/model versions, tokenizer, skill corpus/manifest/compiler revision, sandbox/policy, OS, CPU/GPU/RAM/disk, dataset split and test oracle. Record configuration and artifact SHA-256. No secrets or private code in public manifests; sanitize logs.
- Train/select skills only on train partition. Separate dev calibration; freeze test protocol, thresholds, corpus, routing settings and exclusions before hidden test. No updating during scored tasks except designated lifelong-learning track; that track scores final holdout and charges learning overhead separately and amortized.
- Each task restores exact initial snapshot. Disable shared external state and cache across variants. Cold cache = empty result/semantic/index-derived runtime cache, documented OS/provider prefix state; warm cache = reproducible prewarm on train or prior public task sequence, no hidden solutions. Measure index cold build separately; warm/cold paired experiments randomly interleaved; provider cache state UNKNOWN if inaccessible. Cache hits count as access and provider-reported usage, not zero tokens. Avoid double-counting cache partitions.
- Run offline deterministic benchmarks first. No external API paid calls or physical platform claims. Mock providers gauge dispatch control but cannot establish real tokens, model success, savings or invoice. Actual provider calls and tariffs require user authorization, budget reservation, usage capture and settlement. Missing API fields remain null, not zero.
- Independently verify acceptance against hidden functional tests, integration/regression, security/adversarial checks and expected effect boundaries. Human adjudication if rubric requires, blinded to condition. Retain failed attempts and every dispatch/retry; no picking best of N. Record timeout/failure/abstention/policy denial separately. Keep task denominator fixed; report validity conditions for task failures.
- For storage evaluation follow DATA_STORAGE_PLAN: real license-cleared stratified sample plus synthetic scale sets 10k, 100k, 250k, 500k, 1m; disk 1,10,20,40,80,160,500+ GB where feasible; record exact vs near-duplicates, scripts, license proportions, languages. Use identical bytes, workload and durability semantics for all systems. Measure peak build temp disk, index + raw/archive overhead, read/write throughput, crash consistency and retrieval recall. Large unrun scale BLOCKED/NOT_RUN, no extrapolation PASS.

## 4. Measurements

Per run record actual input/output/reasoning/cache-read/cache-write/uncached tokens (provider semantics normalized without adding overlapping fields), provider count, retries, declared and settled USD, request IDs redacted/hashed, local CPU seconds, GPU time and energy if available, peak RSS, disk bytes, retrieval and index duration, wall-clock, accepted status, denial/fallback reasons, regression/test outcomes, security violations and artifact digest. Distinguish gross tokens, provider reported fields, invoiced price, marginal cost under subscription, local compute costs, and measured vs estimated. If reasoning included in output do not add twice; missing reasoning tokens mark UNKNOWN.

For a fixed variant/split:
- success rate = independently accepted tasks / all assigned tasks;
- gross external tokens per accepted task = all actual gross tokens across **all** attempts/tasks including failures divided by accepted tasks; if zero accepted or unknown required data, null;
- cost per accepted task = settled total billed API cost across all attempts/tasks / accepted tasks; subscriptions reported separately and local compute/operational costs separately;
- provider calls per accepted task, time per accepted task (all attempted task wall times / accepted); per-success latencies separate; median/P95/P99 using task-level observations and disclose sample counts (P99 unreliable at small N).
- retrieval recall@K/precision@K against independently labeled relevant skills (multiple valid skill sets annotated); MRR/nDCG supplementary; wrong-selection rate includes actions outside task/capabilities, not merely lexical mismatch; report abstention and coverage. Evaluate retrieval relevance independently from end-to-end success.
- test pass ratio and security regression counts explicitly; no security averaging away unauthorized effects.
- Report median/IQR, bootstrap paired confidence intervals and effect sizes with fixed seeds; compare success rates using matched task-level paired outcomes and confidence bounds. Stratify by task class, OS, cache, repository size, language and model; disclose multiple comparisons. Report aggregate weighted by preset workload distribution, not arbitrary easy-task selection. Rare-event security failure requires dedicated negative test suite; zero observed does not prove zero true risk.

Proposed acceptance draft (not measured, must freeze before tests): no material functional regression, no unauthorized effects/critical security regression, pre-specified success noninferiority margin 2 percentage points with paired 95% CI lower bound above -2 pp overall and report each stratum; no claim when underpowered; numeric success/token target only after baseline. Require positive lower CI bound for savings of primary cost/token outcome; unknown settlement precludes monetary PASS. Any hidden API call invalidates zero-API designation. Use declared hardware limits, exact source hash verification, rollback tests and independent verifier. Thresholds intentionally conservative and may be revised **before** evaluation.

## 5. Staged experiments

1. Harness self-tests (known pass/fail/adversarial, fake provider dispatch audit), local template and transformation tests, no production.
2. Storage: SQLite(+FTS5), Tantivy, DuckDB, RocksDB, LMDB, LanceDB, Qdrant, FAISS, USearch, Chroma, Parquet/Arrow, CAS/BLAKE3/SHA-256, Zstd/LZ4, delta/shared blobs. Individual apples-to-apples category comparisons, never equate different storage functions.
3. Routing retrieval ablation: BM25; local embeddings; hybrid; hierarchy; deterministic rules; top-k; reranking; with/without skill corpus and provenance filter; held-out tasks, same budget.
4. Call-elimination ablation: targeted reads, safe output compression, read coalescing, template reuse, AST patcher, solution cache, procedural memory, failure cache, workflow IR, replay/reconciliation. Do not sum savings percentages; paired full-stack comparison and incremental disable-one ablations. Include cold compile/ingest cost and local resource overhead; record frontload vs amortization across real reuse counts.
5. Real-provider quality and cost experiment (blocked pending approval), dual native/ecological and controlled comparisons, invoice reconciliation; independent audit before any GO.
