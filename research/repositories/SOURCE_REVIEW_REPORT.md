# Source review — technical work package

143 unique metadata records revalidated or retained from the prior checkpoint. The interrupted 15-row inventory was repaired by re-querying 111 successful canonical names and additional candidates. All final rows were parsed and deduplicated via GitHub numeric ID.

Pinned donor registry: 34 records from 28 unique repository names. Review grades: {'L3': 24, 'L2': 4, 'L1': 115}. L3 is targeted donor source + dependency/test-file evidence, **not** whole-repository audit or live execution. All new tests and benchmarks NOT_RUN. The evidence originated in prior checkpoint; source bodies were not copied.

| Repository | Review | Donors | Reviewed commit | License |
|---|---|---|---|---|
| Aider-AI/aider | L3 | NSE-D003 | 5dc9490bb35f9729ef2c95d00a19ccd30c26339c | Apache-2.0 |
| ast-grep/ast-grep | L3 | NSE-D015 | 30681ec7ae6896352781672dc6fa6129ab5d5d97 | MIT |
| BLAKE3-team/BLAKE3 | L3 | NSE-D012 | 5598db50296ffeb363f7fe37e81c99fa5eb35121 | Apache-2.0 option verified; Cargo.toml dual/multi license check |
| cisco-ai-defense/skill-scanner | L3 | NSE-D018 | 8ca4e5a880ac2b284870ea0470a352650c274d2c | Apache-2.0 (LICENSE file; metadata NOASSERTION) |
| cloudflare/agents | L3 | NSE-D016, NSE-D017 | 1e22659ab14a52762165c66f8b21deb13259fdd1 | MIT |
| copier-org/copier | L3 | NSE-D014 | 1511dd10af65826396c78ef32ac3fb4faa1944fa | MIT |
| datalayer/agent-codemode | L3 | NSE-D027 | 74033470b4f5021e62a9be4ba7a41b6f336be502 | BSD-3-Clause |
| DougTrajano/pydantic-ai-skills | L3 | NSE-D033 | d56e30f0ae5bd0eacaaacdc6b2ae35b380fe4c46 | MIT |
| huggingface/smolagents | L3 | NSE-D020 | e31bf18292d54d7708759a6b026f88f7cf06b6cc | Apache-2.0 |
| langchain-ai/langgraph | L3 | NSE-D008 | 2d0dc8c66c5b11e74e58dbe7fa01a09b28158d26 | MIT |
| mem0ai/mem0 | L3 | NSE-D009 | 01e71093f862b7a76d83384433f7be3a955da06e | Apache-2.0 |
| microsoft/LLMLingua | L3 | NSE-D006 | 2c6af3f84b9a8f85d6b0903ec13dbed26b7dccf8 | MIT |
| oraios/serena | L3 | NSE-D004 | 4ae5e870e05804d7c05f296f199848061670bbcf | GPL-3.0-or-later (Serena application); SolidLSP MIT |
| quickwit-oss/tantivy | L3 | NSE-D010 | 472077abd060cb38b266de61a5aa7cafc793617e | MIT |
| restic/restic | L3 | NSE-D013 | c1812b9fb6f13c8ca8ba9edc47af12fb32da57ca | BSD-2-Clause |
| rtk-ai/rtk | L3 | NSE-D001, NSE-D002 | bfdbcec4153fbd69da7845c66802ebdac757c631 | Apache-2.0 |
| sqlite/sqlite | L3 | NSE-D011 | 534d945ddbd5f51d67d070be11fae55804546566 | Public-domain SQLite source (file scope check required) |
| Supersynergy/agent-token-saver | L3 | NSE-D032 | 9251dab988ed09585cb69fe140386e68bd709c42 | MIT |
| vllm-project/vllm | L3 | NSE-D019 | 0e94d321cae600b177156c72d74fcf8dc887780a | Apache-2.0 |
| yusufkaraaslan/Skill_Seekers | L3 | NSE-D024, NSE-D025, NSE-D026 | 64140df0668dc5bfe2409ae68b74701248247c99 | MIT |
| zealgoswami-lab/skillreducer | L3 | NSE-D021, NSE-D022, NSE-D023 | 1c183b5b9f7ea814c40e9c9580a78b83aa71a783 | MIT |
| zhengyanzhao1997/SkillRouter | L3 | NSE-D029 | 2f0c69fe6786bfee6312a1ab5d5f69abdc6bd245 | MIT |
| zhuang-HE/skill-semantic-router | L3 | NSE-D030 | 828ead8b62a493a50aecc53690ab4e120771d80d | MIT |
| zilliztech/GPTCache | L3 | NSE-D007 | a74ac654473f7bf4109118e8576945161616e17a | MIT |
| jgravelle/jcodemunch-mcp | L2 | NSE-D005 | 5e440d1f7658bc76bc28a0a30131063a111b1340 | Custom dual-use; noncommercial permission |
| MineDojo/Voyager | L2 | NSE-D028 | 55e45a880755d0c8c66ca7fb5fe7962ac8974f89 | MIT |
| OSU-NLP-Group/SkillWeaver | L2 | NSE-D034 | f2a63d65d0f6ff46ac30e817cede8797f8f25b97 | MIT |
| tsvelovskiysv/claude-skill-router | L2 | NSE-D031 | 8d8232b0442e78dc3c94baa204bff4b3d18b06de | MIT |

## Important gates
- Metadata SPDX is not a legal grant. jCodeMunch custom noncommercial terms make production reuse BLOCKED pending permission. Serena app GPL-3.0-or-later is reference-only with standalone SolidLSP MIT component requiring a distinct file-level audit. Restic and LangGraph are architectural references.
- RTK: guarded output should preserve raw recoverability, errors and exit semantics; never capture secrets in restored logs.
- SkillReducer: delta debugging uses model-based oracle with upfront cost; deterministic compression has to preserve safety and fidelity.
- MCP Code Mode: generated bindings can reduce tool schema exposure and orchestration calls, but only through independently authorized execution; generated Python is untrusted.
- Source URLs and blob SHAs are in DONOR_COMPONENTS.jsonl; static source evidence does not imply all dependencies were audited or tests passed.
- Pinned licenses may apply at particular file scope. No external code was downloaded into the public repo.
