# NSE token economics: research wave 3

Verification date: 2026-12-26. Status: PARTIAL research, no NSE effectiveness claim, no paid calls. This work treats a task solved by a mechanical function instead of a model as fundamentally different from a model that consumes a shorter prompt. It inventories algorithms and evidence, not skill installations.

## Corpus and limits

95 distinct primary-source URLs, including 89 arXiv records and six first-party vendor sources. Exact arXiv-ID comparison against the original 32-item master paper inventory found no overlap. This does not establish no overlap with every other expansion wave nor 89 new repositories: a paper may have multiple implementations and a repository can implement multiple papers. Check the canonical URLs and IDs in ECONOMY_SOURCE_INVENTORY.json; the accompanying TSV is the extraction source. Nine papers received full-text review, one an abstract/table review, 79 other papers abstract/project or selected source review. Source-level donor inspection was targeted, not exhaustive. Peer-review status remains unknown and all author measurements are unreplicated by NSE. No raw trajectories or third-party corpora were downloaded.

| Priority | Research decision |
|---|---|
| P0 | Evaluate early in controlled experiment, not production integration approval. |
| P1 | Prototype on replay/synthetic tests after gates and rights verification. |
| P2 | Candidate for later comparison; usually model- or domain-specific. |
| P3 | Architectural reference, local inference only, open weight modifications, or currently poor fit. |

## Highest-value discovery: the cost denominator is the verified solved task

| Source | Author result (not transferred to NSE) | Interpretation |
|---|---|---|
| [TokenEconomizer](https://arxiv.org/abs/2610.22732) | Mean cache-aware spend reduced 18.4–30.9%; Pass@1 rose in 4/5 settings, one fell by 1 point. Six SWE-bench repositories, five harness/model configurations, three seeds. | Tailor tool surface to repository and intervene at repeated failure signatures. Do not indiscriminately cap retries. |
| [TurnCost](https://arxiv.org/abs/2610.15093) | Replay of 600 public trajectories: 98.6% prompt tokens cache hits; treating all input as uncached estimated about 7x cost; 84% variance associated with turn count, 4% observation size. Delegation increased cost in half of evaluated conditions. | Optimize useful progress/turn and measure cache invalidations. Association not causality and replay not invoice data. |
| [AgentDiet](https://arxiv.org/abs/2509.23586) | 39.9–59.7% input reduction; 21.1–35.9% spend reduction in reported Trae/Claude/Gemini coding experiments on SWE-bench Verified and Multi-SWE-bench Flash. | Full trajectory hygiene matters; preserve evidence that verification needs and charge condensation calls. |
| [DTOC](https://arxiv.org/abs/2609.26121) | Six DeepSWE tasks, five model settings; Sonnet 4.6 and GPT-5.4 input fell 10.3% and 12.7%, steps 2.4% and 32.3%; per solved task spend about 3x and 3.5x lower respectively. Other models mixed. | Hide outputs by handle, recover exact bytes if needed. Small sample and model-dependent; no irreversible deletion. |
| [Paritok gateway](https://arxiv.org/abs/2609.22114) | Tool schema gating removed 21K–57K per turn; compaction about 2% of priced prefix per turn; accumulated savings can grow approximately quadratically with length in tested regime until cap. | Reversible compaction, selective schemas and price-aware attribution; do not equate removed static bytes with saved input dollars. |
| [Paritok-4B](https://arxiv.org/abs/2608.24188) | 300 SWE-bench Lite: retained 25.7% context and 86.5% of original single-shot solve rate. Line-numbered variant retained 27.8% context and 89.3% solve rate; 30 original-only vs 17 compressed-only, p=.079. | Loss of quality is material even if conventional significance test fails. Targeted source reading, code identities and exact retrieval may be safer. |
| [LazySweep](https://arxiv.org/abs/2612.28038) | 7,215 sessions seven price ratios replay within 6.8% of hindsight optimal; eager mask baseline 1.6–2.3x input expense on five live coding runs, solve within 2 points. | Mark stale spans, postpone sweeping until cache replacement break-even or hard context limit. New preprint, not repeated by NSE. |
| [Beyond Token Savings](https://arxiv.org/abs/2609.32961) | ~35k runs, three open-weight models, SWE-bench Verified and Terminal-Bench. Reducing token usage to about one third could increase completion time 20–80% on certain local policies. | Track per-task outcomes, not aggregate averages; token, elapsed, CPU/GPU and accuracy Pareto fronts differ. |

### Failure-loop design

TokenEconomizer's profiling is a warning against failure-signature blacklists: 36/50 successful runs repeated a signature; 45 of 60 sampled tasks had a repeated first error, and about 51% of spend came after that repeat. These figures are from the authors, not inference on local code. A repeat is a diagnostic signal. Persist fingerprint of tool, normalized error class, source snapshot, arguments, process exit, relevant state and repair hypothesis; detect unchanged state. After one unproductive recurrence choose independent mechanical diagnostic or an alternative recipe, then assess progress. Hard-stop only on a true budget/security/concurrency constraint; bounded fallback is not guaranteed success.

## Context pipeline: don't confuse compression and storage

1. User intent plus exact workspace snapshot, file hashes, relevant symbols, required tests and trust boundary build a compact manifest.
2. Deterministic rank by symbol/path/dependency, BM25/FTS and cheap feature rules. Dense retrieval and reranking opt-in measured fallback. Preserve full context off-model by content hash.
3. Allow tool schemas only if capability-authorized and likely useful; next level returns fields or bounded snippets. Unknown task triggers recall of additional schemas or strong fallback. Never remove critical write/validation constraints merely to trim prompt.
4. Extract code spans with stable identifiers, source sha/byte coordinates and enclosing scope/import/type context. Reconstruct omitted lines on explicit request. Hash extraction output so corruption detectable. Exact recall is distinct from summary facts. Query-aware local compressors can augment but do not replace parseable structural retrieval. If tokenizer differs from provider, use estimated counts only.
5. Keep system/policy and decision evidence stable, append new state. Track token rent and cache-break cost separately. Do not mutate all history after each change. Work around context caps via explicit compaction with artifact references, preserving immutable inputs/provenance. If summarizer invokes external model, charge the summarizer prompt, completion, cached tokens and fallback.
6. Files changed since last snapshot invalidate span and task-specific summaries. An agent must never mistake outdated summary for current sources. Require source SHA validation and permission on each dereference.

For algorithm families see RECOMP, Selective Context, Adaptive-RAG, Self-RAG, DRAGIN, ACON and ACE entries. Gist tokens, ICAE and AutoCompressors compress internal model states; they are not generic compression of text submitted to proprietary APIs, and are not first-line NSE donors.

## Tool schemas: progressive disclosure can remove a structural tax

[TRACER](https://arxiv.org/abs/2610.21267) reports adaptive trie-based next-tool filtering of 128 to 5 candidates, around 80% less input per step for one tested GPT-5.4 setting, with selection accuracy +4.7 points; 21 of 24 settings improved. [Semantic Tool Discovery for MCP](https://arxiv.org/abs/2603.20313) uses 140 queries, 121 tools on five servers: 99.6% less *tool schema tokens*, 97.1% Hit@3, MRR .91. [Scalable LLM Agent Tool Access](https://arxiv.org/abs/2607.15593): over 3,000 tools, recall 98% at top 15, 23.8x lower reported tool-selection token usage; not whole-task token saving. These benchmarks differ and cannot be ranked by those percentages.

Anthropic [MCP code execution](https://www.anthropic.com/research/code-execution-with-mcp) illustrates ~150K→2K tokens for one workflow, not generic benchmark. [Advanced tool use](https://www.anthropic.com/research/advanced-tool-use) separately reports large tool-catalog/agent examples. The model sees searchable capability metadata and selects necessary tool schemas, or a bounded code program calls tools and returns the reduced result. Tool search must not expose unauthorized tool names; retrieval confidence is not authority. Version-pin schemas and authorization, return machine-readable failures with source handles. Data flowing through tools stays inside local sandbox unless explicit authorized disclosure.

## Model-call elimination

A deterministic graph of verified commands replaces repeated model-driven planning once task semantics are fully captured. Distinguish operation vs user intent: parsing a manifest, doing a git diff, regenerating clients from OpenAPI/protobuf, running formatter, applying an AST codemod, solving a known configuration template, running and parsing tests, common CI config generation, dependency graph, duplicate detection, license inventory and permission gate can be repeatable with **zero external tokens for the mechanical operation**. New requirements, architecture ambiguity or novel failure still need resolution; don't call those zero-token full tasks.

[Agentic Compilation](https://arxiv.org/abs/2604.09718) estimates recurrent five-step web actions at 500 repetitions from $150 dynamic to $15 cached to below $0.10 compiled; compile-only author estimates $0.002–0.092, success 80–94%, human repair needed. Those are cost-model-specific, not universally measured savings. [Tool-Making Self-Evolving Agents](https://arxiv.org/abs/2607.08010) reports 44-node Amazon alarm SOP with 1,500 historical alarms, median latency reduction 42%, error reduction up to 53%, direct call p50 further reduced 62%; not a token benchmark. The reusable artifact may be a compile-to-DAG workflow whose nodes have schemas, types, dependencies, capabilities, input hashes, side effect class, resource bounds, rollback/invariant checks and verification. Never compile a learned workflow authorized to use secrets merely because a model generated it. Use signature, license and exact runtime identity; quarantine self-evolved code; scope output and read-back.

[LLMCompiler](https://arxiv.org/abs/2312.04511), ReWOO, CodeAct and ToolGen illustrate fewer serial model waits, parallel tools, or compact actionable representations. Parallel model calls could increase usage, and writes to same file require serialization by resource. Model-generated plans remain untrusted. DAG compilation doesn't exempt local execution safety. Always record whether a plan can be selected without API call, and whether it needs a new compile/repair.

## Reasoning budget: avoid expensive mistakes in both directions

Use explicit complexity and risk signals (scope touched, unfamiliar stack, ambiguous requirements, security-sensitive tasks, hidden-test failure, dependency graph, local deterministic confidence), provider-supported controls, and verified output. Cheap deterministic candidate first, local resolver second, strong model as needed. The same problem should not silently escalate because a cached model never solved it; failed attempts count.

Chain of Draft reports math/QA token reductions, TALE predicts budget, ThinkPrune/CoT-Valve/RL and ACTS/ESTAR reduce reasoning lengths depending on model/data. They are mainly mathematical/general reasoning studies, no coding universal transfer. Privately hidden reasoning often isn't observable or interruptible on external APIs; don't build essential mechanisms around parsing it.

Counterevidence: [Stable Answers, Unfinished Reasoning](https://arxiv.org/abs/2609.09989) evaluated 3,520 early-exit consensus rules; none met all proposed acceptance conditions, a 32% shorter rule stopped on a later abandoned answer around one in nine times. [When Budget Forcing Fails](https://arxiv.org/abs/2612.02436), about 410k responses ten models: extra “Wait” adds 28% thinking for +0.67 points (CI −0.67 to 2), but 2k cap lost about 10.8 points. A fixed max effort or minimum effort is not necessarily efficient; tests must arbitrate. [LLMRouterBench](https://arxiv.org/abs/2601.07206) on 400k+ items, 21 datasets, 33 models, ten baselines found many routers close and some complex ones worse than simple. Run cheap classifier and deterministic baseline before neural routing; calibration by task family, model version and project. No router can guarantee cost/quality on out-of-distribution requests.

## Cache taxonomy and safe reuse

| Layer | What it reuses | External token effect | Critical safeguards |
|---|---|---|---|
| Exact result | Verified artifact/output for same inputs | Can eliminate all model calls for operation | Input SHA, principal/workspace, dependencies/env, policy/version, freshness and verification |
| Semantic result | Similar prior intent | May eliminate call only after compatibility/independent verifier | Similarity not equality, negatives, adversarial paraphrases, cross-workspace partitioning |
| Tool read coalescing | Same snapshot-bound tool result | Fewer repeated read results, possible turns eliminated | Revision and permissions; mutation invalidates |
| Failure memory / negative cache | Failed state or absent artifact | Avoid redundant attempts | Scope, TTL, invalidation, repair awareness; no deny of new evidence |
| Prompt cache | Prefix KV state at hosted provider | Input billed lower, tokens still counted | Exact prefix identity, cost break-even, model-specific TTL |
| KV / attention cache | Intermediate state on own inference hardware | No direct external token reduction | Model/tokenizer/position identity, precision, eviction, RAM/VRAM/disk/network |

MeanCache, SCALM, VectorQ, GPT Semantic Cache, SISO and Continuous Semantic Caching provide quality/cost threshold ideas. Production code changes cannot be accepted merely on semantic hit; cache artifact must pass exact verification under new snapshot. Conservative fallback on relevant security or policy change. Cache tenant boundaries may not be relaxed for hit rate. Require key includes canonical principal, workspace ID, revision, intent schema/version, tool identity/arguments, execution policy, input bytes, dependency/toolchain lock identity, verifier version and allowed output type. Store compact pointer, not secrets or raw history, and enforce TTL/size. Hash is identity, not authorization.

Vendor guides: [OpenAI prompt caching](https://developers.openai.com/api/docs/guides/prompt-caching), [Claude prompt caching](https://platform.claude.com/docs/en/build-with-claude/prompt-caching), [Gemini context caching](https://aistudio.google.com/docs/caching); current effective prices/fields must be captured at experiment time, not hard-coded from this study. Claude documentation standard 5-min write 1.25x, one-hour 2x, read 0.1x with model exceptions. OpenAI cache-write may be contained inside total input; normal input = total − read − write according to its example. Different providers have different meanings. [OpenAI Batch](https://developers.openai.com/api/docs/guides/batch) vendor 50% less charge and 24h window: no reduction in number of logical requests or token count; suitable for authorized bulk jobs not interactive coding loops.

### Local inference

CacheBlend, CacheGen, Prompt Cache, LMCache, KV-Repurpose and structural KV audits are relevant when running models locally; model state is not portable across tokenizer/model variants. [Remote KV tiers](https://arxiv.org/abs/2610.21500) reports remote hits under their hardware slower than recompute (p50 .88s vs .31s and long tail), so measure transfer vs compute, contention, failover. EAGLE/Medusa/Lookahead/speculative decoding and AWQ/GPTQ/FA2 can affect throughput and local RAM/VRAM, not external API count. Quantization and speculative acceptance require local quality tests. Prefer existing inference engines rather than build attention kernels. Local LLM costs electricity, memory, time and operational overhead; local fallback can be useful for classification but can also increase latency and cost.

## Structured output

Schema-driven local decoding (XGrammar, XGrammar2, Grammar-Aligned Decoding, Decode-Time Grammars, ToolSpec) may reduce invalid-output retries and excessive free text, but structure is not truth, command authorization or semantic correctness. Validate patches, arguments, effect class and state with deterministic tools. Proprietary provider schemas may add prompt overhead and neither expose states nor guarantee constraint adherence in every use case. Use compact typed commands and bounded error return; exact local artifact and test logs stay external. Don't compare artificially constrained output to unrestricted baseline without quality.

## Engineering order

1. P0 measurement adapter, tool-output reversible handles, selective schema retrieval, failure-loop detection and cost-aware stable-prefix compaction.
2. Verified mechanical templates and operation/result memoization keyed by snapshot. DAG scheduler with least privilege, static safety check and independent test/verification.
3. Extend deterministic targeted reads with symbol/AST/path/dependency retrieval; local BM25 then dense if it beats a cheap baseline. Make tool and context selectors auditable. Local code span compressor shadow mode only.
4. Router/cascade and local small classifier only after cost per verified success measured. Collect calibration failures and avoid repeated expensive fallback.
5. Local inferencing/KV and grammar engine opt-in for target hardware. Benchmark and license before accepting any third-party source.
6. Stop if failure count, security regression, hidden-test quality, stale or misleading evidence, cost or tail latency gets worse beyond prespecified gate.

No savings percentages in this report are additive. NSE can remain provider-agnostic via explicit adapter contract but cannot force API internals of a provider to adopt open-weight methods. All production outcomes remain NOT_RUN. 
