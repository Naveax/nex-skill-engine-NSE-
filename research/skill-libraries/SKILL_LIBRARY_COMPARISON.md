# Skill libraries: corpus versus registry versus executable package
As of 2026-12-26. A01–A03 checkpoint PARTIAL. Each row is source-reported unless an independent tree count is explicitly stated. Zero archive downloads, zero execution tests and zero paid API usage.

## Priority order for NSE research (not production quality rankings)
| Priority | Source | Publisher count / scope | Why use it | Main limit |
|:--|:--|:--|:--|:--|
| P0 metadata | GitSkills v1.1 | 3,796,777 occurrences; 1,877,923 distinct contents; 282,199 repos | Broadness, occurrence/provenance and companion metadata, auditable corpus | CC-BY compilation does not license original data; credentials/PII possible; not unique working abilities |
| P0 overlap | Agent Skills Corpus | 109,312 raw; 55,698 dedup; 29,205 licensed text | GitHub+GitLab+Gitee, explicit redistribution gate, duplicate groups and taxonomy | Narrower snapshot; per-file license still needs review |
| P0 retrieval benchmark | Skill-Venus | 964,775 skill corpus claim; 1,000 retrieval queries; 250 tasks | Text/package/index tiers and runnable benchmark design | Entire HF tree 97.7 GB, contains several subset variants; package license screening pending |
| P1 package study | ASTRA | 148,134 MD5-distinct SKILL.md; 3.65 GiB archive | Companion directories with optional scripts/templates | MD5 text equality must not collapse different companion files |
| P1 text index | SkillMD-138K | 138,133 hash-dedup docs; 20,556 repos; 560 MB | Compact Parquet, text retrieval and hash experiments | No full package contents |
| P1 curated | Skill-Usage | 34,198 filtered dedup skill directories | Realistic agent skill usage and retrieval baselines | Reported license filter and uniqueness not independently audited |
| P1 derived | Skill Atlas | ~1.9M verdict rows | Near-copy grouping and retrieval quality triage | Derived from GitSkills; do not add count; policy verdict not verification |
| P1 metadata | AgentSkillsPro | 37,290 files, 19,612 full text | Quality/security metadata, compact licensing-gated text | HEAD URLs unpinned; concentration in few repos; heuristic licenses |
| P1 engine | AgentSkillOS | 200k+ ecosystem pool claim | Hierarchical selection and DAG orchestration source reference | Root LICENSE missing at pinned SHA; code copied only with valid rights; actual repo tree has 53 SKILL.md |
| P1 engine | SkillCenter | 125,114 website total | Offline SQLite FTS5 and source-grounded generated knowledge | Most entries generated research/tech; pinned README total differs, 125,988 from enumerated groups |
| P2 discovery | SkillsMP | Primary catalog shows >1M in one category | Broad long-tail discovery | Category/occupation overlap and changing listing counts; precise unique total unknown |
| P2 discovery | Skills.sh | Unique total unknown | CLI install signals and cross-agent compatibility | Catalog/telemetry not verified offline corpus |
| P2 package discovery | ClawHub | Third-party reported 89,030 listings (not independently paginated) | Publisher driven versioned packages and supporting files | Untrusted packages with possible external execution |
| P2 regional | Tencent SkillHub | Official repo 130k+ skills; 20k+ enterprise subset | Chinese ecosystem and API docs | Explicit ClawHub sync; count overlap; root SPDX NOASSERTION |
| P2 pointers | VoltAgent, Composio | ~1000+ links or entries per respective claims | Curated entry points | Links, skills, integrations and plugins are different objects |

Primary source manifests are in `SKILL_LIBRARY_INVENTORY.json`. GitSkills v1.0 and v1.1 are versions of one dataset, not two libraries. Current HF v1.1 reflects removal of one repository; use latest version and maintain revocation support. Reference: https://huggingface.co/datasets/mvaccargiu/gitskills ; v1.0 https://zenodo.org/records/21875637 . Sources explicitly identify the count unit.

## Independently measured pinned Git trees
Used official GitHub Git Tree API at 23 pinned HEAD commits, 20 non-truncated responses succeeded and 3 failed transport. Count exact basename SKILL.md among blob paths, distinct Git blob SHA identity; tree metadata only, not downloaded content. Across successful trees: **2,751 paths / 2,501 distinct Git blob SHA / 250 duplicate occurrences**. Git blob SHA is not raw SHA-256, skill package identity, nor semantic uniqueness.

| Repository | Paths | Distinct blob SHA | Skills with scripts/ | templates/ | tests/ |
|---|---:|---:|---:|---:|---:|
| affaan-m/ECC | 1,143 | 949 | 26 | 16 | 4 |
| github/awesome-copilot | 506 | 506 | 47 | 5 | 8 |
| google/skills | 251 | 244 | 60 | 0 | 0 |
| UCSB-NLP-Chang/Skill-Usage | 234 | 203 | 61 | 1 | 0 |
| microsoft/skills | 216 | 215 | 25 | 1 | 0 |
| OpenHands/extensions | 96 | 96 | 29 | 0 | 4 |
| BMAD-METHOD | 76 | 73 | 23 | 1 | 1 |
| openclaw/clawhub | 71 | 71 | 7 | 2 | 2 |
| AgentSkillOS | 53 | 53 | 10 | 1 | 0 |
| openai/skills | 44 | 44 | 21 | 0 | 0 |
| anthropics/skills | 20 | 20 | 8 | 1 | 0 |
| obra/superpowers | 15 | 15 | 3 | 1 | 0 |
| openclaw/agent-skills | 10 | 10 | 5 | 0 | 1 |
| vercel-labs/agent-skills | 9 | 9 | 1 | 0 | 0 |
| vercel-labs/skills | 5 | 4 | 0 | 0 | 0 |
| Tencent/skillhub | 2 | 2 | 1 | 0 | 0 |
| VoltAgent/claude-code-skills | 0 | 0 | 0 | 0 | 0 |
| LabRAI/SkillCenter | 0 | 0 | 0 | 0 | 0 |
| google/skill-reach | 0 | 0 | 0 | 0 | 0 |
| 0xQuez/skill-atlas | 0 | 0 | 0 | 0 | 0 |

Script/template/test indicators are immediate directory-name presence, NOT a proof of executable semantics, test coverage or security. A script nested elsewhere may be missed; a test can live in repository-level tests/. ClawHub repo internal fixtures are not public registry contents. Full path/commit/blob manifest in `research/evidence/skill_tree_blob_manifest.jsonl`, summary in `skill_tree_counts.json`.

## Seed name disambiguation
Pinned repository identity checks proved the aliases sickn33/antigravity-awesome-skills -> sickn33/agentic-awesome-skills (ID 1134426800); VoltAgent/awesome-agent-skills -> VoltAgent/claude-code-skills (ID 1084853233); affaan-m/everything-claude-code -> affaan-m/ECC (ID 1136590548). GitHub API returned 404 for openclaw/skills; actual official repositories openclaw/agent-skills and openclaw/openclaw are separate. DSH seed is ambiguous: ryasrk/dsh-awesome-skills, yzfly/awesome-dsh-skills, zhiwehu/awesome_dsh_skills all independently exist; no claim that one is the intended seed.
Google Skill Reach (google/skill-reach) is a routing evaluation project, not bulk skill collection. OpenAI skills README now points current examples to openai/plugins. MCP Registry is a server catalog, not a skill corpus.

## Platforms and limitations
- GitHub: raw REST metadata for 39 canonical repositories; branch SHA and selected trees. The inventory is a targeted checkpoint, not ecosystem completeness.
- GitLab: official platform docs and scanning announcement retrieved. Agent Skills Corpus claims 8,713 GitLab skills; OS-wide GitLab pagination NOT_RUN. https://docs.gitlab.com/user/duo_agent_platform/customize/agent_skills/
- Gitee: Chinese query retrieved source skill pages e.g. https://gitee.com/mohitagw/pm-claude-skills/blob/main/skills-i18n/zh/wechat-article/SKILL.md ; 250 Gitee corpus entries publisher-reported, not independently counted.
- Codeberg and SourceHut search returned robots exclusions (BLOCKED for attempted method); Bitbucket search zero relevant results, INCONCLUSIVE, not proof of absence.
- Kaggle: relevant whitepaper and competition output found, no verified large corpus yet. https://www.kaggle.com/whitepaper-agent-skills
- AgentSkills specification, Claude Code, Gemini CLI, Antigravity, Codex and OpenCode skill docs/catalog search performed. Cursor and Hermes catalog search only PARTIAL (official sources not fully resolved), alternative source links in discovery log.
- Skills.sh, SkillsMP, ClawHub, Tencent SkillHub, agentskills.in and official MCP registry examined via published pages/repository docs; no registry API full crawl performed.
- Multiple web queries + exact repository and branch requests logged in `research/discovery/skill_search_query_log.jsonl`. Search depth/pagination/saturation NOT_RUN for global coverage; do not equate result count with retrieved unique repositories.
