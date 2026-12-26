# NSE — Skill library expansion, wave 2 (2026-12-26)

**PARTIAL, research only.** This checkpoint continues the previous public research commit 48eb66bb0a1bdd432392b85cb78d44274fd1d06e. No production or Tokonom code changes. No skill installation, execution, or skill-content archive download. No paid API calls.

## Verified evidence counts

- Downloaded and read only the GitSkills v1.1 `repos` metadata Parquet (19,636,724 bytes), not the `artifacts` or `artifact_siblings` dataset. 282,199 actual rows, 282,190 normalized distinct public repository URLs (9 normalized duplicate names); 276,754 absent from both prior inventories.
- Combined original research + wave 1 + GitSkills: 302,808 unique URLs. Wave 2 specialty research adds 122 URLs not already in that union: **302,930 candidate repository URLs**, not independently verified multi-skill libraries.
- 50 tree attempts: 44 new complete nontruncated multi-skill Git trees, 5 not multi, 1 truncated. 16,255 exact-case SKILL.md path occurrences. Combined wave 1 + wave 2: **1,031 distinct directly tree-verified multi-skill repositories; 61,732 path occurrences.** The older baseline comparable 16 verified trees is not included in this count. No global unique skills count.
- 59 additional catalog source records (35 reported numerical metrics, 52 direct publisher pages, 6 stale publisher pages, 1 publisher announcement), 180 separate specialty candidates (43 publisher-reviewed multi-collection claims, 26 indexed skill paths, 111 other indexed leads). 39 corpus source reviews, 10 new URLs relative to previous checkpoint; 28 of 30 HF metadata requests verified, 2 size-cap blocked. Categories and publisher claims overlap.
- Cross-platform metadata download blocked/error. Column-projected artifact scan hit the deliberate metadata range cap before a shard could be read. The zero projected rows are not a measurement of zero skills. No bulk skill content archive was downloaded.

## Major findings (publisher claims, not additive)

| Source | Count | Evidence |
|---|---:|---|
| RuleHub | 2,082,862 indexed SKILL.md files | https://www.agkey.net/ |
| SkillsVote | >1.68M discovered files, >790K format-valid | https://github.com/memtensor/skills-vote |
| Fudan DataHub | >1.4M skills, university announcement | https://news.fudan.edu.cn/2026/0414/c3541a148813/page.htm |
| Skills-2M | 2,119,830 metadata rows; 238,707 repo pairs; 2,119,828 IDs | https://huggingface.co/datasets/zhangdw/skills-2m |
| GitSkills v1.1 | 3,796,777 occurrences; 1,877,923 publisher hash groups | https://huggingface.co/datasets/mvaccargiu/gitskills |

GitSkills was known in original master research; the new contribution is the actually read and normalized metadata table, not discovery of a new source. Sources may index the same skills. Dataset compilation licenses do not authorize reuse of the original files. RuleHub automated access is restricted by terms; Fudan direct catalog access was unavailable; SkillsVote full corpus download unverified. No bypass of service limits.

RuleHub publisher categories include tool use (479,365), business (375,596), development (274,195), testing/security (216,595), data/AI (177,101), DevOps (157,701), documentation (140,258), content/media (123,779), and professional groupings. They may overlap and are not evidence of safe/runnable skills. Specialty research includes robotics, aerospace, CAD/EDA, networking, education, accessibility, legal, medical research, computational science, weather, geospatial, game development, and industrial automation.

## Public delivery
This public commit contains summary/status, GitSkills metadata observation and derived index counts, 50 new tree checks (public URLs, tree SHA, counts), and reduced catalog/specialty/corpus public inventories. The separate owner checkpoint contains the complete 302,930 URL index, 1,031 direct verified collections, detailed reviews and checksum manifest. Raw Parquet, skill bodies, account/request metadata and raw connector logs are excluded. No execution, license clearance, or production acceptance. Further research remains PARTIAL.
