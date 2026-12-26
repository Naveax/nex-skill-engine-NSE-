# Competitor analysis — source-bounded comparison

**No verified universal competitor superiority.** This compares targeted mechanisms with sources, not marketing as proof. Existing Tokonom remains policy/budget authority. Static tests read ≠ execution. Unreported planned/failed feature state is UNKNOWN, not absent.

| Candidate | Domain | Implemented source evidence | Not verified / limitations | Tests run |
|---|---|---|---|---|
| [Skill_Seekers](https://github.com/yusufkaraaslan/Skill_Seekers/blob/64140df0668dc5bfe2409ae68b74701248247c99/src/skill_seekers/cli/skill_indexer.py#L54-L86) | Skill management/compilation | Pinned index and bounded retrieval; source conflict detector | Global million-scale dedup/token evidence unknown | NOT_RUN |
| [SkillReducer](https://github.com/zealgoswami-lab/skillreducer/blob/1c183b5b9f7ea814c40e9c9580a78b83aa71a783/skillreducer/stage1/ddmin.py#L8-L45) | Skill compression | Oracle-gated delta minimization, staged disclosure, overlap handling | Upfront API cost and benchmark-specific faithfulness trade-off | NOT_RUN |
| [Cloudflare Agents](https://github.com/cloudflare/agents/blob/1e22659ab14a52762165c66f8b21deb13259fdd1/packages/agents/src/skills/catalog.ts#L167-L310) | Skill catalog/runtime | Catalog and security-sensitive mounted resource paths; typed runtime candidate | Local-first deployment/sandbox proof and large corpus not verified | NOT_RUN |
| [pydantic-ai-skills](https://github.com/DougTrajano/pydantic-ai-skills/blob/d56e30f0ae5bd0eacaaacdc6b2ae35b380fe4c46/pydantic_ai_skills/_toolset.py#L142-L262) | Skill executor | Selected typed executor and path boundaries | No evidence for model-free routing or scale | NOT_RUN |
| [SkillRouter](https://github.com/zhengyanzhao1997/SkillRouter/blob/2f0c69fe6786bfee6312a1ab5d5f69abdc6bd245/src/export_retrieval.py#L19-L59) | Skill retrieval/ranking | Metric helpers for retrieval; static code | Actual routing results and end-to-end quality unknown | NOT_RUN |
| [skill-semantic-router](https://github.com/zhuang-HE/skill-semantic-router/blob/828ead8b62a493a50aecc53690ab4e120771d80d/skill_router.py#L57-L287) | Local routing | TF-IDF cascade and source tests | Task diversity/calibration, tokenizer and fallback unverified | NOT_RUN |
| [Claude skill router](https://github.com/tsvelovskiysv/claude-skill-router/blob/8d8232b0442e78dc3c94baa204bff4b3d18b06de/skill_router/semantic.py#L45-L53) | Local routing | Local cosine retrieval | Tests not read in this donor; correctness/scale unknown | NOT_RUN |
| [RTK](https://github.com/rtk-ai/rtk/blob/bfdbcec4153fbd69da7845c66802ebdac757c631/src/core/runner.rs#L18-L84) | Output compression | Guarded compression fallback and language-sensitive filtering | README percent is not accepted-task token savings | NOT_RUN |
| [Aider](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/repomap.py#L365-L610) | Code access | Repository graph map and budget-ranked tags | Not standalone skill compiler or million-skill registry | NOT_RUN |
| [Serena](https://github.com/oraios/serena/blob/4ae5e870e05804d7c05f296f199848061670bbcf/src/serena/tools/symbol_tools.py#L45-L140) | Code access | Symbol overview/find and LSP-targeted retrieval | GPL app vs MIT SolidLSP; production component audit required | NOT_RUN |
| [jCodeMunch](https://github.com/jgravelle/jcodemunch-mcp/blob/5e440d1f7658bc76bc28a0a30131063a111b1340/src/jcodemunch_mcp/tools/get_ranked_context.py#L102-L160) | Code access | Context budget packing | Custom restrictions block commercial reuse; targeted L2 | NOT_RUN |
| [Mem0](https://github.com/mem0ai/mem0/blob/01e71093f862b7a76d83384433f7be3a955da06e/mem0/memory/main.py#L314-L412) | Memory | Metadata/scope and procedural memory paths | No physical offline or task-cost test here; tenant isolation benchmark | NOT_RUN |
| [LangGraph](https://github.com/langchain-ai/langgraph/blob/2d0dc8c66c5b11e74e58dbe7fa01a09b28158d26/libs/langgraph/langgraph/pregel/_algo.py#L348-L760) | Workflow | Checkpoint-aware scheduling | Not deterministic model-free for each application; graph execution must constrain effects | NOT_RUN |
| [MCP Code Mode](https://github.com/datalayer/agent-codemode/blob/74033470b4f5021e62a9be4ba7a41b6f336be502/agent_codemode/discovery/codegen.py#L45-L81) | Tool composition | Typed Python generator mapping tools | Generated code untrusted, live MCP NOT_RUN | NOT_RUN |
| [Voyager](https://github.com/MineDojo/Voyager/blob/55e45a880755d0c8c66ca7fb5fe7962ac8974f89/voyager/agents/skill.py#L61-L127) | Experience/skill library | Skill add/retrieve implementation | Minecraft/embodied benchmark cannot generalize to coding | NOT_RUN |
| [SkillWeaver](https://github.com/OSU-NLP-Group/SkillWeaver/blob/f2a63d65d0f6ff46ac30e817cede8797f8f25b97/skillweaver/knowledge_base/code_verification.py#L39-L125) | Verified skill learning | Static generated code check, benchmark harness source | No independent source output success or security proof | NOT_RUN |
| [Cisco skill scanner](https://github.com/cisco-ai-defense/skill-scanner/blob/8ca4e5a880ac2b284870ea0470a352650c274d2c/skill_scanner/core/analyzers/cross_skill_scanner.py#L34-L150) | Security | Cross-skill analysis source and safe fixtures | Scanner does not grant execution; adversarial recall unknown | NOT_RUN |
| [LLMLingua](https://github.com/microsoft/LLMLingua/blob/2c6af3f84b9a8f85d6b0903ec13dbed26b7dccf8/llmlingua/prompt_compressor.py#L459-L1007) | Prompt compression | Compressor source and source test | No NSE quality or local performance proof; constraints can be lost | NOT_RUN |
| [GPTCache](https://github.com/zilliztech/GPTCache/blob/a74ac654473f7bf4109118e8576945161616e17a/gptcache/adapter/adapter.py#L12-L290) | Semantic cache | Adapter source and tests | Semantic collision/refusal, privacy and revision gates needed | NOT_RUN |
| [Copier](https://github.com/copier-org/copier/blob/1511dd10af65826396c78ef32ac3fb4faa1944fa/copier/_main.py#L1291-L1518) | Parametric generator | Run copy/update logic and unsafe template tests | Unsafe hooks and source trust require explicit control | NOT_RUN |

## Provisional shortlist (not a final rank)
- Skill routing: TF-IDF deterministic candidate + SQLite FTS5/BM25; compare embedding rerank to reduce false selections.
- Compilers: Skill Seekers + SkillReducer progressive disclosure + verified typed capability compilation; note unverified mass preprocessing costs.
- Local runtime: sandboxed typed execution; compare OS and WASM isolation, do not equate interpreter regex checks with sandbox.
- Structural access: Aider graph, Tree-sitter/LSP, AST-grep. License-blocked alternatives kept as references only.
- Token optimization: RTK guard, local retrieval, deterministic templates and Code Mode; compare LLMLingua under code/policy fidelity.
- Memory: existing Tokonom guard + Mem0/graph concepts, no additional runtime without acceptance.
- Security: Cisco scanner, policy/lockfile/provenance, deny unverified executable.
- Storage benchmark: SQLite/FTS5, Tantivy, BLAKE3/SHA-256, CAS, Zstd, vector optional. No service required initially.
