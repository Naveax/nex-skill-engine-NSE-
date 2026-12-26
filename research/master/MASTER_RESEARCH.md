# NEX Skill Engine — Master Global Research V2.0

**Status: PARTIAL — research checkpoint, not production approval.** Date: 2026-12-26 Europe/Istanbul.

## Scope and method

NSE aims to reduce the work requiring model calls, not merely shrink prompts. The Tokonom imported snapshot is preserved. The inventory distinguishes raw query hits, canonical repository identities, metadata review, source review and benchmark evidence. Public URLs and original source identifiers are recorded; no third-party code archive or private user data is published. Search results are intentionally not executed.

- Start: repository Naveax/nex-skill-engine-NSE-, main commit 41f662796f8e295d01503eb083c4781390fd233e, tree 5a8e0f634d8ef8eb99c248b8f0358b1080db757c.
- Separate research/global-research-v2 branch; first checkpoint ec7ce9fc8d0cffe3b226c7d7ec0aa3a5c8a93c7a.
- No local Git clone: HTTPS Git operation failed certificate validation; connector read/write used instead; no TLS validation bypass.
- No open PR/issue or active queued/waiting/in-progress CI at initial remote check. No CI triggered intentionally.
- Search families: repository queries, stars bands, page 1/2, topics, README language partitions, Chinese/Japanese/Korean, file search terms, GitLab direct API, alternative web sources, academic publications and seed exact identities. Search budgets bounded; no GitHub full-coverage claim.
- Use repository ID where available, canonical URL otherwise. Forks are separate code origins pending upstream relationship analysis. Do not add marketplace counts; content-level duplicate sampling distinct from semantic duplication.
- No paid model experiments or bulk archive transfers. All current benchmark measurements are documentation/paper results or prior Tokonom evidence, not fresh provider measurements.

## Research map

| Area | Evidence and working output |
|---|---|
| Global search | discovery/SEARCH_QUERY_LOG.jsonl, DISCOVERY_LOG.jsonl, raw query logs, alternative APIs, code search |
| Canonical inventory | inventories/REPOSITORY_INVENTORY.jsonl and CSV, classification and duplicate table |
| Libraries/data | skill-libraries, datasets, manifests/DOWNLOAD_MANIFEST.json, evidence/skill_tree_* |
| Source donors | donor-analysis, repositories, algorithms, token-optimization |
| Academic | papers/PAPER_INVENTORY.json, reproducibility matrix |
| Safety/rights | security, licensing |
| Original baseline | tokonom-integration, evidence/tokonom_fetch.json |
| Future design | architecture, benchmarks |
| Coverage and status | master/COVERAGE_MATRIX.json, RESEARCH_STATUS.json; reports/ |

## Answers to directive questions
1. Largest located data sources: GitSkills/GitSkills v1.1 (card says 3,796,777 occurrences, 1,877,923 content-hash groups), Skill-Venus (reported 964,775 corpus), SkillCenter, AgentSkillOS, ASTRA and SkillMD-138K. Catalogs such as SkillsMP provide discovery, not proven distinct downloadable inventory. See exact versioned records in skill-libraries.
2. Global distinct count UNKNOWN. The pinned tree sample observed 2,751 SKILL.md paths and 2,501 distinct Git blob hashes; not a global estimate. Neither semantic equivalence nor cross-dataset union measured.
3. Official packages such as Anthropic skills and ASTRA package examples contain companion scripts/assets. Actual executable fraction requires sandboxed per-item verification; unknown.
4. SkillMD-138K is a text corpus; catalog listings/instruction records cannot be classified as executable packages. Use SKILL_FORMAT_MATRIX.
5. Deterministic router candidates: existing Tokonom local decision, skill selection/retrieval from AgentSkillOS/SkillCenter, lexical capability filtering + hybrid retrieval. Comparative winner UNKNOWN until labeled retrieval benchmark.
6. Typed compiler/IR, pinned DAG, template/scaffolding and AST transforms are practical; SkillReducer is research compression with upfront cost and fidelity caveat; narrative skills need not become executable.
7. No universal verified maximum. LLMLingua/SkillReducer and tool-output compression have task-specific evidence, not whole-task savings. SkillsBench results can improve success while raising tokens; evaluate successful-task ratios with failed attempts.
8. Reuse templates, code components, exact verified workflows and local AST transforms. Use narrow tools and selected evidence instead of full repo; reject uncertain automated edits.
9. Known-schema scaffold, formatting/parser transforms, local tests, lint, deterministic build/report, cache hit with exact verified input can avoid external dispatch. Novel requirements, complex architecture and ambiguous bugs often need model fallback. Count all hidden calls.
10. Quarantine metadata first, source provenance and per-item license, content-addressed hash, semantic candidate adjudication, immutable versions, allowlisted sandbox execution and independent approval.
11. 516→80 decimal GB requires 6.45x combined storage ratio, unverified. Exact dedup, normalization, zstd/delta, shared dependency storage and compact indexes plausible; raw retention and temp peak separate. Disk ratio does not establish API or token ratio.
12. Tokonom source demonstrates scoped context suitability, targeted reads, read coalescing, failure memory, local decisions, read recipes/sanitized exchange, budget/completion/retry and idempotency, templates, routing/cost ledger and feature-flag policy. Imported evidence historical, not a live pass.
13. NSE candidates: multi-source million-scale registry, license/provenance per item, dedup graphs, capability IR, isolated script execution, structural code indexing. Check later Tokonom version modules before asserting absent; current snapshot analysis not exhaustive.
14. Donor candidate map gives pinned paths/symbols and conditions. Reuse permissive narrow components only after rights and local tests.
15. Architectural references: full agent frameworks, learned skill mining and cloud services; no blind framework import. GPL/custom noncommercial or unknown rights require explicit review or independent implementation.
16. NSE-specific capability contracts, provenance graph, policy/execution boundary, identity/verification lifecycle and Tokonom adapters may need original glue. Reuse robust parsers/indexers rather than rewrite.
17. Avoid rewriting existing Tokonom cost/routing, completion, scoped memory, read coalescing, idempotency and retry gates without evidence; extend interfaces.
18. Preferred hypothesis: modular local catalog/CAS and FTS, optional local rerank, deterministic capability kernel and OS-isolated executor with Tokonom fallback. Compare markdown-only, vector-only and learned approaches; no final architecture choice yet.
19. Benchmarks at 10k–1m skills, 1–500+ GB with original vs synthetic loads, cold/warm, CPU/GPU/RSS, index/rebuild/WAL and retrieval quality. Same machine and conditions.
20. Matched tasks and fixed models, independent hidden tests, regression/security gates, all failures and retries counted, real provider usage/invoice (if authorized), successful-task/token and successful-task/USD. Quality non-inferiority first, no cherry-picking; no actual savings claimed.

## Stop conditions

This is a real checkpoint, not full global saturation. The search results remain only partially screened; further pagination, reference following, alternative source access, independent corpus counts, full L3 source/tests/dep audits, evidence scoring and actual matched benchmarks remain. Refer to BLOCKED and NEXT_AGENT_HANDOFF.
