# Quarantine policy — önerilen, henüz runtime değil

**Default: deny execution.** Public source, star count, commercial logo, signature, LLM assessment, publisher "safe" badge veya permissive license safety clearance değildir. SHA match source integrity gösterir; publisher authority veya behavior garanti etmez.

## State machine (approval authority independent of skill/model)

- DISCOVERED → METADATA_ONLY: source URL + canonical ID, fetch date and authorization. No files downloaded for unresolved source. Unknown license => metadata only, no redistribution.
- RAW_QUARANTINED: authorized fetch by collector; no exec, no hooks, no archive expansion outside isolated staging, no Git LFS/submodules without separate admission. Record bytes/digest.
- REJECTED / HOLD_LICENSE / HOLD_SECURITY: if license unknown/mismatch, corruption, unexpected code/script/dependency, detection findings or unbounded parser. Rejected blobs inaccessible to runtime; only minimal redacted audit.
- PARSED: safe archive parser; size, file count, depth, path, symlink/hardlink, case collision, reserved filename/device metadata validation. SQLite open immutable/read-only with arbitrary extension loading disabled; verified safe source and resource limits.
- NORMALIZED_UNTRUSTED: extract metadata and text as untrusted. Keep exact raw->canonical mapping; normalized hashes not semantically merging authority. Security tests and license filter.
- REVIEWED_INSTRUCTION: instruction-only approved capability scope, never treat skill instructions as host policy. Runtime retrieval data label, credentials removed; no side effects without broker.
- EXECUTABLE_CANDIDATE: scripts/template transforms/typed workflow assembled behind network-off, no-persistent-credential execution. Lockfiles, SBOM, static scanner outputs, allowlisted artifacts/digests, OS and runtime pin; independent test fixtures.
- VERIFIED_EXECUTABLE: human/authorized policy and independent verifier pass with manifest, effect boundaries and exact input contract. Capability-limited with new execution checks at every invocation. Transactional publish; TTL/expiry and version invalidation.
- REVOKED: remove active index pointer, invalidate cache keys, make descendants revalidate. Keep permitted audit metadata and tombstones; never silently delete original provenance or reuse revoked output.

## Required manifest
`source_url, canonical_repo, revision, retrieval_time, archive_digest_sha256, byte_size, file_count, per_file_digest, per_file_license_spdx, copyright_notice, dependency_lock_digest, SBOM_digest, parser_version, normalizer_version, compiler_version, static_scan_rules_hash, advisory_db_version, sandbox_profile_digest, test_suite_digest, verifier_run_id, verified_at, effective_capabilities, deny_effects, data_class, owner_scope, expiry, revocation_ref`.

Absent required capability or provenance field means quarantine. License permission applies file/derived-artifact level; repo license alone does not prove vendored data license. Conservative deny for missing/noassertion, mixed derivative conditions and NC restrictions until reviewed. Do not publish raw potentially licensed source, raw data or detection hits.

## Runtime restrictions
- Treat skill and model output as candidate data only. Broker controls tool method, schema, argument constraints, allowed file roots and network endpoint class. No credentials in environment; opaque credentials outside executor only for explicit broker operation.
- For general native code use more robust OS-level isolation than language-level interpreter wrappers; VM/isolated app kernel where supported. Capability-limited WASM useful for curated small transforms only. Windows requires its own platform validation (restricted tokens/job object and isolation semantics tested, not inferred from Linux).
- Deadline, memory, file size/count, subprocess count and CPU quota. Stdout/stderr bounded and redacted, exact full logs private storage with access controls only when needed.
- Dry-run and effect manifest first. Writes in disposable overlay; verifier path independent; promotion atomic checks expected git commit and patch test evidence.
- Re-verify after update, expiry, policy changes, dependency changes, vulnerability DB change affecting admitted package or changed provenance. Changed skill cannot inherit previous approval.
- Failure: discard overlay, preserve redacted reason, blacklist artifact-version for scoped context, no repeated model calls beyond budget; no approval override by skill.

No execution of internet-obtained malicious material during research. Tests use inert synthetic fixtures and fake connectors, never real secret/external side effect. This research policy is not implemented or certified.
