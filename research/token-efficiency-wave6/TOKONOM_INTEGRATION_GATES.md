# Tokonom incremental integration gates — Wave 6

## Priority 0 (evaluate first; not claims of new savings)
| Work package | Integration | Required evidence |
|---|---|---|
| W6-01 | Versioned exact data cards: namespace, source hash, observed_at, valid_to, supersedes, bounded field projection, explicit UNKNOWN/CONFLICT. Compare Leviathan-style FTS/BM25 with existing Tokonom typed memory. | Gold queries including conflicting/stale/absent data; no stale answer; canonical ID and provenance equality; measured data-card plus schema overhead. |
| W6-02 | Selective code graph and local source snippets. Reuse existing source/symbol index; invalidate on body hash, parser version, path or changed dependencies. | Same file/line/revision; affected tests preserved; stale dirty snapshot rejected; cost per successful code task, including build/index. |
| W6-03 | Adaptive tool-output externalization. Estimate break-even before adding tools; preserve exact error anchors, return compact structured projection, recover original by scoped hash. | Compare no plugin vs current V10 vs V10+new. Tiny jobs must not get a new large tool schema. Retain all original output with explicit expiry, correct read ACL, test error cases. |
| W6-04 | Shape-aware serializer: compact UTF8 JSON default; eligible flat tabular CSV/TSV or TOON only if tokenizer and lossless round-trip pass. | Model tokenizer counts per shape; exact recovery, Unicode, escaping, types, nulls, duplicates and nested schema edge tests. |
| W6-05 | Stable prompt cache and routing. Canonical ordering without semantic changes; versioned prefix, exact provider/model/session/tenant scope; route only genuinely safe auxiliary tasks. | Provider usage details, cache matches/misses, no hidden cross-tenant sharing, no mid-conversation model identity change. |
| W6-06 | Per-task A/B token ledger, reuse TokenSave-style fixture structure and independent Cavewoman fidelity evaluation. | Cost per correct task, raw tokens by class, cached price weighting, index costs, calls, recoveries, uncertainty and p50/p95. |

## Priority 1
- Project wiki/reference corpora: sparse JIT retrieval, source pins and freshness, deterministic updates where possible; only source-licensed corpus packs; production baseline already optimized.
- Repeated compound operations: narrow typed wrappers with local policy gate, no generic untrusted code execution, batch limits and read/write audit.
- PR state summarization: unresolved-only, specific hunk expansion, reliable pagination and dedupe.
- Checkpoint restore: exact missing rules and decisions, not full history; revalidate source and distinguish recovered data from instruction.
- Memory backend consolidation: avoid stacking vector, graph and FTS storage when existing method suffices.

## Experimental, default off
- Visual text compression: model/profile-specific exact-value, logic, code-diff and injection robustness; full live session with accounting for image cache create/read and recovery. Refuse code edits, policy, credentials or exact citation if fidelity is unproven.
- Output length constraints: assess correctness plus semantic fidelity; no truncation of requirements or test evidence.
- Local speculative decode: measure ms/token only; no billed token savings claim.
- Restricted-license or unknown-license repos: research only until clearance; independently designed mechanism, no copied code.

## Measurement contract
Baseline B = actual Tokonom current version under same tasks, model, reasoning and tools. Treatment T = B + one mechanism. Record total provider tokens, all providers involved, cache classes, retries, recoveries, tool calls, quality, exact final task acceptance, wall time, and amortized build/update costs. Compute net difference as (B-T)/B using *one matched denominator*, and separately report price changes. For no-LLM deterministic work use actual avoided calls only when a matched baseline would make them. Never combine source-specific percentages. Current wave: live tests NOT_RUN; integration not attempted.
