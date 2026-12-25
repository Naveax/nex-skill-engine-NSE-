# Conditional architecture proposal

Untrusted catalog → collector → source registry → quarantine/license/security/provenance → RAW CAS → normalization/dedup → OPTIMIZED index → candidate router → typed compiler → approved EXECUTABLE registry → isolated runtime → independent verifier → scoped solution memory. Uncertain task → Tokonom model fallback.

| # | Layer | Responsibility |
|---:|---|---|
|1|Global collector|Metadata by default, bounded requests, checkpoint.|
|2|Source registry|Canonical IDs, aliases, upstream ref and time.|
|3|Provenance|Hash manifests, origin, signature state; hash not trust.|
|4|License validator|Per-skill/file obligations; unknown → metadata only.|
|5|Security scanner|Prompt/script/dependency/archive; no execution grant.|
|6|Deduplicator|Exact blob identity, semantic candidates separate.|
|7|Normalizer|Bounded frontmatter, original bytes/provenance.|
|8|Compiler|Typed contracts and IR; no arbitrary text execution.|
|9|CAS|Immutable blobs; transactional generation pointer.|
|10|Search|Metadata/FTS filters, incremental index.|
|11|Embedding|Optional local pinned model and index version.|
|12|Knowledge graph|Capability/dependency edges, only if measured benefit.|
|13|Capability registry|Operation IDs, schema, effects and verification.|
|14|Deterministic router|Rules, retrieval, confidence/ambiguity abstention.|
|15|Resolver|Pinned dependency, cycle and platform checks.|
|16|Workflow compiler|Typed DAG, budgets, capability and canonical digest.|
|17|Local execution|Separate OS sandbox, bounded IO, network denied.|
|18|Code generation|Verified narrow generators; model fallback for novel semantics.|
|19|Template engine|Typed escaping and deterministic render.|
|20|AST engine|Pinned grammar, symbol reads and source hash check.|
|21|Semantic cache|Candidate only; exact context/tests before reuse.|
|22|Failure memory|Classified failure, TTL, environment/source digest.|
|23|Solution memory|Verified outputs and evidence, privacy/license.|
|24|Verifier|Independent acceptance and regressions, reconcile.|
|25|Model fallback|Abstention only, existing budget authorization.|
|26|Tokonom adapter|One model/budget authority, preserve V7/V8/V9.|
|27|OpenCode adapter|Project scope and capabilities.|
|28|Claude Code adapter|Same protocol, progressive disclosure.|
|29|Codex adapter|Same protocol, nullable normalized usage.|
|30|MCP adapter|Small schemas, opaque handles, outputs untrusted.|

Contract: task envelope includes version, principal/project/snapshot digest, input schema, allowed effects, deadline, idempotency key, test gates, approved budget. Capability manifest binds source digest, inputs/outputs, explicit read/write/network/process effects, lockfile, platform, verification/revocation. Result includes status, scope/input/output hashes, artifact/evidence refs, counters (usage fields nullable), elapsed, RSS and unsettled effects. Skill cannot mark itself accepted.

Gates: quarantine cannot publish executable; unknown license metadata only; insufficient confidence abstain; unknown settlement reconcile before retry; verifier independent; zero API claim only with zero dispatch and hidden dependency audit; no metered experiments without permission. Existing Tokonom guards remain.

GitSkills/SkillMD/ASTRA are candidates, not trusted code. SQLite FTS5/Tantivy/ONNX/Tree-sitter candidates not winners. SkillReducer preprocessing cost and semantic fidelity must be accounted for; SkillsBench indicates quality and token effect separate. No production recommendation final before independent study.
