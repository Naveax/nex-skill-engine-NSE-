# Method for falsifiable task economics

Status: PLAN_NOT_RUN; external paid experiments not authorized; Tokonom additional daily API budget target $0.30 preserved, not spending permission. Use existing public/redacted replay where lawful, local fixture programs and offline harness first, no credentials or private data in public outputs.

## Counters and equations

Capture provider request ID and local operation UUID (without secrets), start/end, run/model pricing identity, task/snapshot/strategy, tool IDs, cache mode, retry/fallback ancestry, raw reported counters, mapping version, verification and actual/estimated cost labels. Redact before logs leave machine.

Partition input only if documentation semantics support it: ordinary input U, cached read C_r, cache write C_w. Split output O public and R hidden reasoning only when native report defines reasoning as a subset; otherwise retain native total and mark hidden unavailable. Avoid summing subsets twice. Logical external tokens per operation = U+C_r+C_w+O+R only when disjoint. If provider reports no cache-write category, mark unknown, not zero. Store raw counts and normalized counts separately. Input text tokenization estimate is ESTIMATED and must not replace provider reports.

Cost = sum(U*p_u+C_r*p_r+C_w*p_w + output_total*p_out) per provider pricing terms plus fixed tool charges, storage, cache TTL charges; when reasoning separately priced use documented buckets. Prices per token (convert million-token rates). Actual billed vs API usage-based estimate vs counterfactual replay are separate metrics. Local CPU/GPU compute, disk, wall time, peak RAM/VRAM, and measured energy separate; subscription zero incremental spend is not zero model consumption.

Primary task objective: all external tokens spent across successful, failed, retried, abandoned, fallback, verification and summarization calls / number of independently verified successful tasks. Similarly total actual/estimated API dollars per verified success, wall time distribution per attempt and success. If no success denominator is zero, report undefined/infinite (not zero). Include uncertainty/paired outcomes not just aggregate ratio.

Compile amortization: if compile+verification costs C_build, dynamic execution cost C_dynamic, verified reusable exec C_exec, break-even repetitions N > C_build/(C_dynamic−C_exec) only if denominator positive, with change/repair/drift recompile and failures included. Separate first-use and steady state. Semantic cache break-even expected false-hit detection, verifier and miss cost. Model cascade expected strong fallback cost = C_cheap+p(fallback)*(C_strong+C_reprefill+C_verify)+cost of all failed attempts; measure joint probabilities per workload rather than unconditional global thresholds. Delegation is worthwhile only if sum of specialized invocation, context rebuild, verification and fallback is less than full-context baseline with same quality.

Cache-aware compaction: compare eager removal cost (cached prefix invalidation/re-prefill, compactor time/usage) with projected cost of carrying stale tokens at cached rate over expected future turns. Mark not yet swept, sweep on budget inequality or hard cap; verify lossless restore. For cold cache and warm cache experiments, explicitly seed only when authorized, log hit counts. Actual price may be model-dependent or promotion, don't create calls to measure it without permission.

## Factorial design

Freeze tasks, source commit, dependency lock, tool schema version, all models/harnesses, OS/CPU/GPU/RAM, time to finish cap and independent test definitions. Pair per-task identical seed/order where supported. Pre-register primary outcomes, quality/security non-inferiority margin and family-wise multiple-comparison handling, task difficulty and operation strata. Repeat a pilot across seeds when costs permit; deterministic local tests multiple repeats distinguish noise. Report exact tasks and seeds (public IDs only), median/P95/P99 and uncertainty with sample size. Small samples label exploratory, not generalized.

| Arm family | Compare |
|---|---|
| Tool surface | all schemas vs BM25 top-k vs local classifier top-k w/recall vs dynamic trie |
| Context | unchanged full baseline vs targeted read vs reversible handles vs eager/sweep compression vs learned compressor |
| Cache | disabled results vs exact result vs verified semantic candidate; independent prefix cold/warm |
| Agent loop | full model loop vs local diagnostics/verified recipe/guard; failures and false early-stop separately |
| Work execution | default loop vs declarative workflow vs deterministic compile; cold build and repeated tasks, side effects and migration invalidation |
| Router | no route/strong baseline vs simple rules vs calibrated local classifier vs neural router/cascade; include extra prompt and fallback |
| Reasoning | provider default/adaptive supported low-medium-high; never infer hidden count by response length |
| Local inference | best optimized existing engine, quant/grammar/speculative/KV policies on same hardware and tasks |
| Combined | ablated NSE+Tokonom under same seeds and gates; no additive claimed percentages |

Use SWE-bench Verified, Terminal-Bench public tasks if terms allow, and open-source or synthetic fixtures for native GUI/CLI/API build, TS/Python/Rust/C#/C++ refactor, dependency/library migration, CI/CD, DB schema, unit/integration/regression tests, long session, offline tool calls, cross-repo versioning and security-sensitive tasks. Include known template hit, near miss, stale solution, and genuinely new problem. Nexowire/Veosky/Cleaner-like workflows in public synthetic repos, no private code. Include malformed schemas, malicious output content (test fixtures only, don't execute untrusted scripts), stale SHA, simultaneous writes, tenant boundary, invalid prompt caches, and resource limit. Reversible output retrieval with omitted dependency/line case, summary corruption and tool schema recall/regeneration. 

## Proposed acceptance policy and limitations

Non-inferiority-quality gate prespecified per task set by owner; until agreed, any negative accuracy change is benchmark-required, not PASS. Compare task matched outcomes (paired solve improvements/regressions), verify security-critical invariants must pass; observed cost/task savings need uncertainty and no confounding price changes. Require zero bypass of permission and verification in adversarial fixture set; not a blanket security guarantee. Report false positive semantic hit, false denial negative cache, stale result exposure, fallback rate, invalid structured command, unsafe write, recovery latency, tool selection Recall@k, output restore correctness, exact byte match, cache stale/poison outcome, index update time, success/call/token/cost. Guardrails as deterministic and verified as possible. New low-quality strategy can't be a strong baseline. No inaccessible vendor-only data presumed known. No paid calls or actual model execution in this research wave, no results.
