# NSE skill library expansion — 2026-12-26

**Scope: research only. PARTIAL; GitHub API rate limit stopped further queries.**
Baseline: research/global-research-v2 e9bf0876e5f101697acfc64bc5bb1a9635fefa70.
No skill archives downloaded; no skill installed, executed, or integrated. No changes to Tokonom or production code. The earlier research inventory stays intact; this folder is a distinct expansion.

## Observed results

- 22,340 distinct normalized repository candidates across search, publisher indexes, and source tree verification (21,387 absent from prior inventory). Search candidates are not accepted libraries.
- 11,334 distinct publisher-indexed repository pointers; 10,990 absent from prior repository inventory. The pinned Chat2AnyLLM and majiayu pointer extraction alone contributed 10,762 normalized URLs.
- 1,255 source-tree attempt observations. 987 new distinct multi-skill repositories after deduplication and excluding previous 21 entries and previously verified multi-tree sources; 925 were absent from the prior general repository inventory.
- 45,477 exact-case SKILL.md path occurrences across the 987 selected nontruncated repository trees. This count is not semantic or cross-repository uniqueness. One specialist-domain subset of 591 verified trees has 27,239 path occurrences and 25,322 distinct Git blob SHAs.
- 80 publisher-operated source URLs observed (catalogs, datasets, collections, research and adjacent resources, not 80 independent skill libraries), and 248 third-party resource records (246 distinct exact URLs).
- 1,497 distinct Hugging Face dataset search candidates; 276 screened for probable relevance, not verified usable corpora.
- Direct multi-skill tree review grew from the previous comparable 16 confirmed trees to 987 new trees (61.7× the previous count). The requested 100–200× direct-verification target is not yet reached. Broader candidate discovery is much larger, but not equivalent evidence.
- No global unique skill count: null; no sum of marketplace counters; no implied license clearance.

## Major newly observed publisher counts

| Resource | Publisher metric | Source |
|---|---:|---|
| Skills-2M | 2,000,000+ metadata records | https://huggingface.co/datasets/zhangdw/skills-2m |
| SkillMD.com | 1,819,340 indexed SKILL.md entries | https://skillmd.com/about |
| Skills Directory | 870,687 indexed listings | https://www.skillsdirectory.com/ |
| SKILLMINE | 857,956 valid marketplace records | https://huggingface.co/datasets/AnonymousAuthors/SKILLMINE |
| Claude Skill Registry | 397,194 registry-reported dedup entries; 114,363 raw archived SKILL.md reported | https://github.com/majiayu000/claude-skill-registry |
| agentskill.sh | 279,000+ listings | https://agentskill.sh/ |
| SkillCenter Bundles | 216,938 declared skills, contains earlier source families | https://huggingface.co/datasets/Tommysha/skillcenter-bundles |
| GuildSkills | 195,000+ listings | https://guildskills.com/ |
| Agent Skills Atlas | 141,783 listings | https://agentskillsatlas.com/ |
| ASTRA Scripts | 28,954 script-containing skill directories, subset of parent | https://huggingface.co/datasets/zhangdw/astra-skills-scripts |

These are heterogeneous publisher counts, not the same unit, not independently recounted, not additive, not execution-safe or licensed by default.

## Domain coverage

The verified domain labels overlap. Compute/performance/CPU/GPU/hardware (62), software languages (89), frameworks (98), DevOps (93), data/AI (78), science (86), multimedia (74), office/business (86), international (22), general (392). See analysis/EXPANSION_STATUS.json. Query-based labels are not independent proof of every individual capability in a repository.
Source-tree examples: NVIDIA/skills 739 paths (593 distinct within that tree); AMD/skills 41; scientific/biomedical 1,706; astronomy 1,675; law 673. Licenses from metadata only.

## Public delivery scope
This public checkpoint publishes the aggregate results and top tree-verified collections only. The separate private user checkpoint contains the sanitized complete candidate inventory and tree evidence. Raw connector/API logs and private metadata were intentionally excluded. No source archives, skill installation, license clearance, execution, or production changes. GitHub search rate limiting ended the earlier wave; partial research only.
