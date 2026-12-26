# Dataset overlap, storage and identity
Status PARTIAL. A source-based dependency graph and one independent Git-tree observation; no bulk arrays downloaded. Never sum catalog counts.

## Known direct overlap and potential overlap
1. GitSkills v1.0: 3,797,117 occurrences, 1,877,981 content groups, 282,200 repositories. GitSkills v1.1: 3,796,777 occurrences, 1,877,923 content groups, 282,199 repositories. HF card documents removal of a repository (340 artifact rows and 347 companions); versions are not independent. Zenodo v1.1 DOI 10.5281/zenodo.25458212. Reference https://huggingface.co/datasets/mvaccargiu/gitskills and https://zenodo.org/records/21875637.
2. Skill Atlas explicitly derives from GitSkills: ~1.9M labels/index entries, no incremental count justified. https://huggingface.co/datasets/0xQuez/skill-atlas
3. ASTRA's producer used GitHub skill directories discovered via skills.sh, skillstore.io, agent-skills.md plus seeds. SkillMD-138K used GitHub searches, clone and agentskills.in. Skill-Usage used skills.sh and skillhub.club. These are potentially overlapping GitHub snapshots; no pairwise intersection measured.
4. Tencent SkillHub explicitly synchronizes global sources including ClawHub, hence overlap is expected and the totals must not be summed. https://github.com/Tencent/skillhub/blob/main/README_EN.md
5. Skill-Venus data has 50k, 100k, 500k, and full subsets, plus text and complete package formats. They are alternative scale variants, not separate unique corpus additions. https://huggingface.co/datasets/inclusionAI/Skill-Venus-Data
6. SkillCenter's research-generated and tech-reference entries are different entity types from agent skill directories. Compare on taxonomy and task evidence, not count.

## Independent observation
20 nontruncated pinned GitHub source trees: 2,751 exact SKILL.md paths, 2,501 distinct Git blob SHAs (250 repeated occurrences = 9.0876% of sampled paths). This is convenience sample, not ecosystem estimate. No byte-level SHA-256 or normalized/semantic package comparison was run. Git blob hash is raw-blob identity proxy including Git's object framing. Files and paths recorded in evidence/skill_tree_blob_manifest.jsonl. A script directory count is not a runnable-skill count.

## Reproducible future overlap experiment
- Start with a metadata-only artifact per source, pinned dataset version, stable source URL, commit, path, file size and license evidence.
- Preserve unique occurrence ID (source provider, repository ID, commit, path) separately from content SHA-256.
- For every verified file, compute raw SHA-256 of bytes; optional normalized-content hash for CRLF/newline/encoding normalization, but keep raw and bind semantics of normalization version. For packages index a canonical sorted path, member type, byte length, hash, mode, and safe dependency manifest; different scripts under the same SKILL.md produce different package IDs.
- Join hash values only when algorithm and framing match. Otherwise obtain license-approved contents and hash independently. Retain all provenance edges including ambiguity and source removals.
- Report pairwise exact intersections, union, Jaccard, and directional inclusion. Include raw occurrence counts, distinct documents, distinct package IDs and tested execution contracts separately.
- Near duplicate candidates via MinHash/LSH or SimHash over normalized tokens; inspect cluster drift, threshold sensitivity/precision and language/domain stratification. Never collapse solely lexical similarity or name.
- For code companions include AST structural signatures for language-aware candidate generation; preserve tests, permission sets, pinned deps and behavioral versions. Merging must require independent semantic and safety validation.
- Use sampled confidence intervals only for random/representative samples; for convenience samples report scope instead.

## 516 GB -> 80 GB hypothesis
Requested transformation would remove 436 GB (84.496% of starting bytes), compression/reduction ratio 6.45:1. No evidence this archive or its performance is real. GitSkills publisher reports 50.5% content-hash copy occurrences in their own dataset; this is **not** identical to 50.5% disk savings, and cannot be transferred to another corpus. If hypothetical 516 GB were uniformly duplicated and 50.5% *bytes* removed, ~255.4 GB would remain and the remaining stages would need a further ~68.7% reduction to obtain 80 GB. That is illustrative only, not achieved measurement.
Measure separately: raw bytes; compressed archive bytes; resident package and CAS blobs; dedup normalized docs; excluded-by-license metadata-only objects; compressed indexes; dependency sharing; execution-ready subset. Keep raw provenance, never silently discard license or source records. An instruction corpus can shrink disk bytes without reducing model tokens; local routing avoids reading irrelevant skills, and deterministic verified execution can eliminate a model call. Benchmark each mechanism with same task and success criteria.
