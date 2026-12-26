# Collection and donor licensing policy
Checkpoint 2026-12-26; these are conservative engineering screening gates, not legal advice or a determination of rights for particular files.

Use SPDX license identifiers and expressions from https://spdx.org/licenses/. Match exact file and pinned source license, preserve all notices and attribution, distinguish packaging license from upstream contents, and preserve source repository identity. A repository is not permissively licensed merely because it is public or under a permissive organization. A root license may not govern vendored subdirectories, images or code generated from third-party sources. A GitHub null/NOASSERTION license field is a metadata warning, not a grant.

| License family | NSE pre-admission |
|---|---|
| MIT, BSD-2/3-Clause | Candidate; exact license and copyright retention, check third-party conflicts. |
| Apache-2.0 | Candidate; attribution, license/NOTICE, modifications and patent provisions must be preserved. |
| MPL-2.0 | Separate file-level obligations; legal compatibility review before integrating affected source. |
| GPL, LGPL, AGPL | Compatibility review; dependent on distribution/combination/network-service structure, version and exceptions; no blind copy. |
| CC-BY | Attribution and modifications disclosure; scope may be data/docs, not code; check provenance. |
| CC-BY-SA | Attribution and adapted material share-alike compatibility review. |
| CC-BY-NC / NC-SA | Exclude commercial production absent separately obtained rights; metadata-only discovery until clearance. |
| CC0 / public domain | Confirm valid dedication, scope and original authorship/third-party rights. |
| Custom, missing or ambiguous | Quarantine; store metadata/url only, do not copy into production or publish source content. |

Primary references: https://opensource.org/licenses?categories=popular-strong-community ; https://creativecommons.org/cc-licenses/ ; https://spdx.org/licenses/ .

## Concrete evidence
- LabRAI/SkillCenter: MIT root LICENSE retrieved at 055e29ee68630e8659015be2ff7a49878c5dd8a0. Generated skill/library contents still require source provenance.
- vercel-labs/skills: MIT LICENSE retrieved at cf40f6eb937e8ec9212250622e95d59b276f6802.
- google/skill-reach: Apache-2.0 LICENSE retrieved at aa9bd3cc847827bc29963320ce227c9ee7c23d72, inspected source header matches.
- ynulihao/AgentSkillOS: pinned README displays MIT badge, GitHub license null, root LICENSE fetch returned 404 at c3cfae10ea34a13973c461273ad9c5cc4aa907fe. Direct source integration remains BLOCKED pending explicit governing license. Architectural ideas may be studied; no source copy.
- lawrence3699/agent-skills-corpus: pinned docs/permission evidence at 5b5b4df597b0474c01f6a28f2061c109d3ad9d72 describe CC0 metadata, MIT scripts and individual license-gated skill text. GitHub API NOASSERTION reflects mixed/custom detection. Keep exact provenance; no blanket relicensing.
- GitSkills, SkillMD-138K and ASTRA corpus cards expressly distinguish dataset compilation/metadata from original repositories' rights. GitSkills warns that data may contain credentials or personal material. Never place copies in public NSE repository. See SKILL_LIBRARY_INVENTORY.json.
- Skill-Venus declares Apache-2.0 project-authored material and separate third-party terms. Do not assume all 964,775 packages qualify for distribution.
- Tencent SkillHub, BMAD-METHOD, Hermes, MCP registry/servers have root API NOASSERTION in metadata; per-file rights must be resolved.
- openai/skills, openai/plugins, anthropics/skills, vercel-labs/agent-skills: API generic root license null; don't propagate another repository's license. Respect each skill-local license and terms.
- sudoping01/skillhub root GPL-3.0 reported by GitHub API; dependency/distribution compatibility gate.
- ComposioHQ/awesome-claude-skills and Skill-Usage generic API license null; README claims do not replace verified file rights.

## Gate workflow
1. Identity: stable repo ID, canonical URL + pinned SHA/path and raw hash. Keep license SPDX expression, license text SHA and upstream notices; source path and effective license hierarchy.
2. Origin: identify forks, mirrors and vendored file lineage. A new permissive root license cannot silently erase original rights.
3. Explicit policy: ALLOW_METADATA / ALLOW_LOCAL_RESEARCH / CANDIDATE_REUSE / BLOCK_COPY / BLOCK_REDISTRIBUTION; unresolved = fail closed for code copy. Record reviewers and evidence.
4. Package manifest: all member files have independent admission decisions; a permissive SKILL.md is insufficient to approve an executable package. Resolve transitive dependency license/profile and optional runtime provider terms.
5. Revocations and removals: support tombstone without destroying necessary proof/history; prevent reactivation via stale caches.
6. Only publish new analysis and metadata into NSE public research branch. No upstream code, full third-party corpus, credentials, sensitive raw traces, or unreviewed archive uploaded.

Machine-readable provisional matrix: `SKILL_LICENSE_MATRIX.json`. Scope is 39 repos; exact per-skill license distributions and transitive dependency audit NOT_RUN. No donor was copied or executed.
