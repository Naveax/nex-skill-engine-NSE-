# Tokonom integration gates — Wave 7

Every method is a research candidate, not a production change. Keep the existing workflow and provider independence.

## P0: measurement / safety before rollout
- Per task cost ledger: actual provider usage (uncached input, cache write/read, output and billed reasoning where applicable) × correct provider rates + all auxiliary calls/retries. Do not double count reasoning if already included in output. Missing usage => UNKNOWN, not zero.
- Compute incremental net value against current optimized Tokonom baseline; cold and warm cache separately. Track denominator task completion and quality. Do not confuse bytes, token estimates, billed effective cost and latency.
- Preserve canonical prefix; before rewrite estimate new cache write/prefix invalidation and expected future read savings. Approve only if lower-bound net benefit > 0 and task evidence remains recoverable. A rewrite has no guaranteed payback if session ends early.
- Archive raw evidence before lossy eviction; content hash, source revision, authority scope, TTL, integrity validation, retrieval on demand; if archive write fails, do not remove. Keep last critical action/result and user constraints.
- Data access boundaries: no cross-project/tenant memory, no secrets from tool output to unapproved model, deny unknown license code/data reuse. Dataset origin and use terms independent of framework.
- Loop detection: repeated equivalent failure/unchanged state, conservative threshold, one bounded redirect, count judge and retry costs. Never silently stop user task or ensure success without tests.
- Learned repo facts: repeated confirmation, exact command evidence, scope to repository/revision/runtime/OS and invalidation on contradiction; user instructions always higher authority.
- Lazy tool discovery: task-specific allowlist, reveal on demand, immutable handles, exact argument/return schema verification. No new permissions via routing.
- Query-focused browser read: verify state/action settlement, use full snapshot on uncertainty or destructive/multi-step interaction; distinguish catalog, snapshot and total agent cost.
- Format router JSON / TONL / TOON / raw: validate lossless round-trip and exact tokenizer, minimum benefit threshold, small structures bypass. Never compress an already compressed payload unless measured benefit.
- Repo filter: file size only candidate prior, task-aware dependencies and on-demand raw path. Test missing essential large files, generated schema, tests, hidden configuration, infra/security, binary metadata.
- Memory search: budget at record boundaries, IDs/source citations retained, raw results independent of optional summarizer, opt-in local or approved provider.
- Fail closed on source revision/hash mismatch, stale UI handle, semantic cache identity or authority mismatch. Always include tests for quality and security.
- Release: NOT_RUN; no production claim. Only promote after paired tasks, regression, stress, negative cases, confidence intervals and cost-quality Pareto pass.
