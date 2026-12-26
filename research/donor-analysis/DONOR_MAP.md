# Donor source map

34 targeted technical donors. All source and test runs NOT_RUN. Scope: 28 projects; no direct code integration.

| ID | Repository / symbol | Decision | Source |
|---|---|---|---|
| NSE-D001 | rtk-ai/rtk / emit_guarded / guarded_output | REUSE | [Pinned source](https://github.com/rtk-ai/rtk/blob/bfdbcec4153fbd69da7845c66802ebdac757c631/src/core/runner.rs#L18-L84) |
| NSE-D002 | rtk-ai/rtk / FilterStrategy / advance_triple_quote | BENCHMARK_REQUIRED | [Pinned source](https://github.com/rtk-ai/rtk/blob/bfdbcec4153fbd69da7845c66802ebdac757c631/src/core/filter.rs#L149-L235) |
| NSE-D003 | Aider-AI/aider / RepoMap.get_ranked_tags / get_repo_map | EXTEND | [Pinned source](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/repomap.py#L365-L610) |
| NSE-D004 | oraios/serena / GetSymbolsOverviewTool / FindSymbolTool | REFERENCE_ONLY | [Pinned source](https://github.com/oraios/serena/blob/4ae5e870e05804d7c05f296f199848061670bbcf/src/serena/tools/symbol_tools.py#L45-L140) |
| NSE-D005 | jgravelle/jcodemunch-mcp / _pack_budget / get_ranked_context | BLOCKED | [Pinned source](https://github.com/jgravelle/jcodemunch-mcp/blob/5e440d1f7658bc76bc28a0a30131063a111b1340/src/jcodemunch_mcp/tools/get_ranked_context.py#L102-L160) |
| NSE-D006 | microsoft/LLMLingua / PromptCompressor.compress_prompt / compress_prompt_llmlingua2 | BENCHMARK_REQUIRED | [Pinned source](https://github.com/microsoft/LLMLingua/blob/2c6af3f84b9a8f85d6b0903ec13dbed26b7dccf8/llmlingua/prompt_compressor.py#L459-L1007) |
| NSE-D007 | zilliztech/GPTCache / adapt | EXTEND | [Pinned source](https://github.com/zilliztech/GPTCache/blob/a74ac654473f7bf4109118e8576945161616e17a/gptcache/adapter/adapter.py#L12-L290) |
| NSE-D008 | langchain-ai/langgraph / prepare_next_tasks / prepare_single_task | REFERENCE_ONLY | [Pinned source](https://github.com/langchain-ai/langgraph/blob/2d0dc8c66c5b11e74e58dbe7fa01a09b28158d26/libs/langgraph/langgraph/pregel/_algo.py#L348-L760) |
| NSE-D009 | mem0ai/mem0 / _build_filters_and_metadata / search / _create_procedural_memory | EXTEND | [Pinned source](https://github.com/mem0ai/mem0/blob/01e71093f862b7a76d83384433f7be3a955da06e/mem0/memory/main.py#L314-L412) |
| NSE-D010 | quickwit-oss/tantivy / Bm25Weight / compute_tf_cache | BENCHMARK_REQUIRED | [Pinned source](https://github.com/quickwit-oss/tantivy/blob/472077abd060cb38b266de61a5aa7cafc793617e/src/query/bm25.rs#L52-L193) |
| NSE-D011 | sqlite/sqlite / fts5Bm25GetData / fts5Bm25Function | REUSE | [Pinned source](https://github.com/sqlite/sqlite/blob/534d945ddbd5f51d67d070be11fae55804546566/ext/fts5/fts5_aux.c#L665-L790) |
| NSE-D012 | BLAKE3-team/BLAKE3 / Hasher.update / finalize / hash | REUSE | [Pinned source](https://github.com/BLAKE3-team/BLAKE3/blob/5598db50296ffeb363f7fe37e81c99fa5eb35121/src/lib.rs#L1251-L1517) |
| NSE-D013 | restic/restic / MasterIndex.AddPending / LookupSize | REFERENCE_ONLY | [Pinned source](https://github.com/restic/restic/blob/c1812b9fb6f13c8ca8ba9edc47af12fb32da57ca/internal/repository/index/master_index.go#L16-L97) |
| NSE-D014 | copier-org/copier / run_copy / run_update / _apply_update | REUSE | [Pinned source](https://github.com/copier-org/copier/blob/1511dd10af65826396c78ef32ac3fb4faa1944fa/copier/_main.py#L1291-L1518) |
| NSE-D015 | ast-grep/ast-grep / TemplateFix / used_vars | BENCHMARK_REQUIRED | [Pinned source](https://github.com/ast-grep/ast-grep/blob/30681ec7ae6896352781672dc6fa6129ab5d5d97/crates/core/src/replacer/template.rs#L1-L100) |
| NSE-D016 | cloudflare/agents / loadSkillCatalog | EXTEND | [Pinned source](https://github.com/cloudflare/agents/blob/1e22659ab14a52762165c66f8b21deb13259fdd1/packages/agents/src/skills/catalog.ts#L167-L310) |
| NSE-D017 | cloudflare/agents / parseSkillScriptPath / validateMountedResourcePaths | EXTEND | [Pinned source](https://github.com/cloudflare/agents/blob/1e22659ab14a52762165c66f8b21deb13259fdd1/packages/agents/src/skills/runner.ts#L72-L136) |
| NSE-D018 | cisco-ai-defense/skill-scanner / CrossSkillScanner.analyze_skill_set | REUSE | [Pinned source](https://github.com/cisco-ai-defense/skill-scanner/blob/8ca4e5a880ac2b284870ea0470a352650c274d2c/skill_scanner/core/analyzers/cross_skill_scanner.py#L34-L150) |
| NSE-D019 | vllm-project/vllm / BlockHashToBlockMap / BlockPool.get_cached_block | REFERENCE_ONLY | [Pinned source](https://github.com/vllm-project/vllm/blob/0e94d321cae600b177156c72d74fcf8dc887780a/vllm/v1/core/block_pool.py#L40-L212) |
| NSE-D020 | huggingface/smolagents / evaluate_python_code / evaluate_ast | REFERENCE_ONLY | [Pinned source](https://github.com/huggingface/smolagents/blob/e31bf18292d54d7708759a6b026f88f7cf06b6cc/src/smolagents/local_python_executor.py#L1646-L1785) |
| NSE-D021 | zealgoswami-lab/skillreducer / ddmin | BENCHMARK_REQUIRED | [Pinned source](https://github.com/zealgoswami-lab/skillreducer/blob/1c183b5b9f7ea814c40e9c9580a78b83aa71a783/skillreducer/stage1/ddmin.py#L8-L45) |
| NSE-D022 | zealgoswami-lab/skillreducer / restructure_body | EXTEND | [Pinned source](https://github.com/zealgoswami-lab/skillreducer/blob/1c183b5b9f7ea814c40e9c9580a78b83aa71a783/skillreducer/stage2/disclose.py#L22-L83) |
| NSE-D023 | zealgoswami-lab/skillreducer / remove_overlap | REFERENCE_ONLY | [Pinned source](https://github.com/zealgoswami-lab/skillreducer/blob/1c183b5b9f7ea814c40e9c9580a78b83aa71a783/skillreducer/stage2/dedup.py#L8-L32) |
| NSE-D024 | yusufkaraaslan/Skill_Seekers / build_index | REUSE | [Pinned source](https://github.com/yusufkaraaslan/Skill_Seekers/blob/64140df0668dc5bfe2409ae68b74701248247c99/src/skill_seekers/cli/skill_indexer.py#L54-L86) |
| NSE-D025 | yusufkaraaslan/Skill_Seekers / select_context | EXTEND | [Pinned source](https://github.com/yusufkaraaslan/Skill_Seekers/blob/64140df0668dc5bfe2409ae68b74701248247c99/src/skill_seekers/cli/skill_search.py#L119-L172) |
| NSE-D026 | yusufkaraaslan/Skill_Seekers / ConflictDetector.detect_all_conflicts | EXTEND | [Pinned source](https://github.com/yusufkaraaslan/Skill_Seekers/blob/64140df0668dc5bfe2409ae68b74701248247c99/src/skill_seekers/cli/conflict_detector.py#L277-L355) |
| NSE-D027 | datalayer/agent-codemode / PythonCodeGenerator.generate_from_tools | REUSE | [Pinned source](https://github.com/datalayer/agent-codemode/blob/74033470b4f5021e62a9be4ba7a41b6f336be502/agent_codemode/discovery/codegen.py#L45-L81) |
| NSE-D028 | MineDojo/Voyager / SkillManager.add_new_skill / retrieve_skills | REFERENCE_ONLY | [Pinned source](https://github.com/MineDojo/Voyager/blob/55e45a880755d0c8c66ca7fb5fe7962ac8974f89/voyager/agents/skill.py#L61-L127) |
| NSE-D029 | zhengyanzhao1997/SkillRouter / main | BENCHMARK_REQUIRED | [Pinned source](https://github.com/zhengyanzhao1997/SkillRouter/blob/2f0c69fe6786bfee6312a1ab5d5f69abdc6bd245/src/export_retrieval.py#L19-L59) |
| NSE-D030 | zhuang-HE/skill-semantic-router / build_tfidf_index / SkillRouter.route | BENCHMARK_REQUIRED | [Pinned source](https://github.com/zhuang-HE/skill-semantic-router/blob/828ead8b62a493a50aecc53690ab4e120771d80d/skill_router.py#L57-L287) |
| NSE-D031 | tsvelovskiysv/claude-skill-router / search | BENCHMARK_REQUIRED | [Pinned source](https://github.com/tsvelovskiysv/claude-skill-router/blob/8d8232b0442e78dc3c94baa204bff4b3d18b06de/skill_router/semantic.py#L45-L53) |
| NSE-D032 | Supersynergy/agent-token-saver / assess / filterWithRtk | REUSE | [Pinned source](https://github.com/Supersynergy/agent-token-saver/blob/9251dab988ed09585cb69fe140386e68bd709c42/src/rtk.ts#L15-L48) |
| NSE-D033 | DougTrajano/pydantic-ai-skills / _resolve_file / _register_run_skill_script | EXTEND | [Pinned source](https://github.com/DougTrajano/pydantic-ai-skills/blob/d56e30f0ae5bd0eacaaacdc6b2ae35b380fe4c46/pydantic_ai_skills/_toolset.py#L142-L262) |
| NSE-D034 | OSU-NLP-Group/SkillWeaver / check_code | REFERENCE_ONLY | [Pinned source](https://github.com/OSU-NLP-Group/SkillWeaver/blob/f2a63d65d0f6ff46ac30e817cede8797f8f25b97/skillweaver/knowledge_base/code_verification.py#L39-L125) |

## Integration priority
1. KEEP scoped Tokonom guards; REUSE candidates: RTK guarded output, SQLite FTS5, streaming hash, Copier templates, Cisco scanner, Skill Seekers indexing, generated typed MCP bindings and evidence-preserving filters.
2. EXTEND: Aider graph map, Mem0 scoped memory, GPTCache evaluation, Cloudflare catalog/manifest, SkillReducer staged disclosures, Skill Seekers conflict-aware references, typed skill executor boundary.
3. BENCHMARK_REQUIRED: lexical/routing, tokenizers, AST transforms, language-specific compression.
4. REFERENCE_ONLY and BLOCKED are not copy permission; no integration until license/security and independent verification.

## Consolidated skill source-review additions

| Donor | Source | Symbol | Decision |
|---|---|---|---|
| SK-DONOR-001 | [core/postprocess/dedupe.py](https://github.com/LabRAI/SkillCenter/blob/055e29ee68630e8659015be2ff7a49878c5dd8a0/core/postprocess/dedupe.py) | build_dedupe_clusters / overlap_ratio_by_fingerprint | EXTEND: cap postings, deterministic order, package/behavior gate. |
| SK-DONOR-002 | [core/skills/index_sqlite.py](https://github.com/LabRAI/SkillCenter/blob/055e29ee68630e8659015be2ff7a49878c5dd8a0/core/skills/index_sqlite.py) | rebuild_index | REUSE idea with streaming, durable generation and uniqueness validation. |
| SK-DONOR-003 | [core/search.py](https://github.com/LabRAI/SkillCenter/blob/055e29ee68630e8659015be2ff7a49878c5dd8a0/core/search.py) | _fts_query / _merge_candidate_ids / _search_rank / _search_single_bundle | BENCHMARK_REQUIRED as local baseline. |
| SK-DONOR-004 | [core/skills/gate.py](https://github.com/LabRAI/SkillCenter/blob/055e29ee68630e8659015be2ff7a49878c5dd8a0/core/skills/gate.py) | run_skill_gate / _allow_for_verdict | REJECT as security gate; optional budgeted quality triage only. |
| SK-DONOR-005 | [src/orchestrator/dag/graph.py](https://github.com/ynulihao/AgentSkillOS/blob/c3cfae10ea34a13973c461273ad9c5cc4aa907fe/src/orchestrator/dag/graph.py) | DependencyGraph.detect_cycle / topological_sort / get_ready_nodes / fail_node | BLOCKED direct code; clean-room concept with fail-closed dependency validation. |
| SK-DONOR-006 | [src/orchestrator/dag/throttler.py](https://github.com/ynulihao/AgentSkillOS/blob/c3cfae10ea34a13973c461273ad9c5cc4aa907fe/src/orchestrator/dag/throttler.py) | ExecutionThrottler.execute_with_throttle / execute_batch | BLOCKED direct code; concept only, preserve Tokonom retry gates. |
| SK-DONOR-007 | [src/skills/hash.ts](https://github.com/vercel-labs/skills/blob/cf40f6eb937e8ec9212250622e95d59b276f6802/src/skills/hash.ts) | hashSkillFiles / collectSkillFolderFiles / isAllowedLinkTarget | REUSE normalized identity only; retain raw hash, mode/type, limits. |
| SK-DONOR-008 | [src/skills/discovery.ts](https://github.com/vercel-labs/skills/blob/cf40f6eb937e8ec9212250622e95d59b276f6802/src/skills/discovery.ts) | discoverSkills / parseSkillMd / isSubpathSafe | EXTEND using package identity instead of names. |
| SK-DONOR-009 | [src/skills/frontmatter.ts](https://github.com/vercel-labs/skills/blob/cf40f6eb937e8ec9212250622e95d59b276f6802/src/skills/frontmatter.ts) | parseFrontmatter / setFrontmatterName | REUSE candidate with strict validation. |
| SK-DONOR-010 | [src/security/commit-policy.ts](https://github.com/vercel-labs/skills/blob/cf40f6eb937e8ec9212250622e95d59b276f6802/src/security/commit-policy.ts) | checkCommitPolicy | EXTEND optional filter; no authorization solely from signature. |
| SK-DONOR-011 | [src/reach/runtime/keyword.py](https://github.com/google/skill-reach/blob/aa9bd3cc847827bc29963320ce227c9ee7c23d72/src/reach/runtime/keyword.py) | KeywordRuntime.match_skill / _match_bm25 / select | BENCHMARK_REQUIRED bounded candidates + confidence abstention. |
| SK-DONOR-012 | [src/reach/overlap.py](https://github.com/google/skill-reach/blob/aa9bd3cc847827bc29963320ce227c9ee7c23d72/src/reach/overlap.py) | rank_corpus / compete / Competition.rival_ratio | EXTEND use inverted index/LSH candidate sets and empirical routing probes. |
| SK-DONOR-013 | [src/reach/metrics.py](https://github.com/google/skill-reach/blob/aa9bd3cc847827bc29963320ce227c9ee7c23d72/src/reach/metrics.py) | classify_invocation_pattern / score_trajectory / compute_f1 | REUSE concepts alongside Tokonom cost, completion and task quality ledgers. |
| SK-DONOR-014 | [scripts/check_skill_usage.py](https://github.com/UCSB-NLP-Chang/Skill-Usage/blob/03446d16f7b659ccc93ac5bd512f62e9b7fabb45/scripts/check_skill_usage.py) | analyze_trajectory_json / is_skill_read / _build_result | REFERENCE ONLY pending exact license; redacted model-neutral events. |
