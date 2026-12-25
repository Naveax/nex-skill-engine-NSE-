# Skill compiler

Stages: bounded frontmatter parse (reject expansion/duplicate keys/oversize), canonical IR, resolve refs under package root, infer candidate capabilities without executing, classify metadata/procedural/template/script/workflow, validate input/output/dependencies/effects, publish metadata-only or approved artifact, independent tests and approval.

Illustrative IR fields: version, kind, source digest, input schema (workspace handle), steps defining operation IDs, typed dependencies, capability set, output schema, network=false, verifier policy. Only allowlisted operations; DAG cycle detection and bounded dynamic branching. No general compilation of prose into safe program. Narrative remains searchable chunks; template uses typed escaping and known slots; script pinned/licensed/reviewed/sandboxed/tested; workflow explicit effects, idempotency and limits.

Lossless disk Zstd; canonical dedup; retrieval input; local extractive selection. Lossy prompt compression only non-critical prose with fidelity tests; preserve exact commands, code, flags, errors, security rules and config. Automatic LLM compression incurs upfront cost and can lose semantics; no mass compile before quality/cost evidence.

Compilation cache key: manifest digest, parser/IR/compiler versions, policy digest, lockfile, platform, verifier version. Dependency or scanner-policy change invalidates approval. No execution at ingestion or automatic package install.
