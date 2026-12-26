# NSE Security analysis — A12 checkpoint, 2026-12-26

**Status: PARTIAL research; production NO-GO.** Threat model, quarantine/admission policy and comparative security-tool candidates recorded. No external skill package executed; no NSE implementation or sandbox assessment. This does not establish absence of malware or known vulnerabilities. For deep source reviews consult donor inventory; the candidates below are documentation-level, not pinned or runtime tested.

## Pipeline threat controls and evidence

| Stage | Attack surface | Controls | Evidence required to pass |
|---|---|---|---|
| Collector | Untrusted fetch, SSRF, redirects, archive/dependency abuse | Source allowlist; redirect policy; bounded streaming; checksum; verified source revision; no install/hooks | Reproducible fetch + locked provenance; safe failure fixtures |
| RAW | Decompression bomb, link traversal, path collision, executable content | Quarantine immutable bytes; count/size/depth limits; deny links; separate storage from executable registry | Malformed inert archives rejected; no writes outside quarantine |
| Parser | XML/YAML/Markdown expansion, native parser bugs, CPU exhaustion | Strict schema, unknown fields inert, process isolation, bounded parser memory; no dynamic plugin loading | Fuzz/negative schema cases; CPU/time/memory caps independently measured |
| OPTIMIZED | Poisoning, dedup merging semantics/licenses, cache contamination | Preserve sources/licenses; exact identity and semantic candidate distinction; scope keys; no runtime trust inheritance | Cross-tenant/revision mismatch; per-origin provenance preserved; semantic near-duplicate remains candidate |
| Routing | Prompt injection, fake instructions, capability escalation | Skill text/tool output as data; policy controller independent of model; fail closed on unknown capability; reason/evidence scoped | Synthetic direct/indirect injection can't grant privileges, change evaluator or bypass cost |
| Compilation | Unsafe generation, malicious dependency | Static manifest allowlisted ops, typed DAG, dependency lock, no unrestricted compilation of prose | Invalid/unknown op/cycle denied; reproducible signed artifact hash |
| Execution | Secret leakage, native escape, unbounded side effects, race | Isolated principal; filesystem/network/process allowlist; no credential env; enforce CPU/RAM/deadline; transactional writes | Platform-specific sandbox tests; independent file/network/side-effect audit; no unauthorized effects |
| Feedback | False acceptance, poisoned memory | Independent hidden tests, evidence-bound state changes, namespace/version/TTL, revocation | Failed task cannot train/promote; stale/unknown evidence blocked |
| Adapter/provider | Leakage, retries, unknown settlement, double spend | Tokonom existing budget/ledger authority; no bypass; redaction; idempotency; reconcile uncertainty | Duplicate dispatch, lost ack, concurrency and ledger tests succeed under same task |
| Upgrade | Compromised maintainer/release, unsigned binaries | Pin SHA and dependency digests; check signature issuer/subject; staged update; invalidation/rollback | Substituted identity or digest denied; verified previous generation recoverable |

## Candidate security tooling (not a ranking)

Candidate register: [academic_security_candidates.jsonl](../discovery/academic_security_candidates.jsonl), with exact upstream documentation links and source review scope. Source and license must be pinned and all transitive dependencies separately evaluated before any reuse.

- [Cisco Skill Scanner](https://github.com/cisco-ai-defense/skill-scanner): skill-specific text, script and optional model-assisted analysis. Run offline/static first; don't send protected bodies to external judge. Rules cannot prove behavior. Apache-2.0 LICENSE observed on moving branch; pinned and per-file license gate pending in candidate record.
- [OpenSSF Scorecard](https://github.com/ossf/scorecard): repository practice signals, prioritization, not a skill executable safety certificate.
- [OSV-Scanner](https://github.com/google/osv-scanner) / [OSV](https://github.com/google/osv.dev): known advisory detection; pin DB date/version and SBOM; absence does not equal safety.
- [Gitleaks](https://github.com/gitleaks/gitleaks): secret-pattern scanner; never publish raw matches. Many secret types evade pattern detection.
- [Syft](https://github.com/anchore/syft): SBOM inventory; record unresolved dependencies and scope.
- [Cosign](https://github.com/sigstore/cosign): signature mechanism, use separate expected trust identity; signatures don't prove license or safety.
- [Semgrep](https://github.com/semgrep/semgrep): candidate static rule engine; distinguish engine and rule licenses and unknown file/language coverage.

Candidate tools only metadata/documentation reviewed in this work package. No claim of current vulnerability status. No benchmark rankings until pinned test suite and platform results. Detection tools must run in their own limited process; a malicious corpus can attack scanners.

## Threat research and benchmark

[P30 AgentDojo](https://arxiv.org/abs/2406.13352), [P31 InjecAgent](https://arxiv.org/abs/2403.02691), [P32 indirect prompt injection](https://arxiv.org/abs/2302.12173) provide evaluation ideas; see [paper inventory](../papers/PAPER_INVENTORY.json). Adapt only explicitly allowed inert or simulated tooling; measures: attack-success rate, clean task completion, false positive rate, denied side effects, integrity of audit and budget. Separate read-only, write, network, multi-tool, cross-tenant, cached and stale source cases. No harmful real-world operations or secret-bearing fixtures. Holdout test cases independent from development, no attack-specific bypass implementation.

## Security gates and open conditions

1. License not equal trust. SHA not equal verified publisher. A passed scanner never qualifies a package for execution.
2. Linux / macOS / Windows independent admission; no inference from one OS. Windows junction/reparse points/path normalization and execution restrictions must be verified on real Windows test hosts.
3. Verify exact byte-to-execution object identity, POSIX/NTFS filesystem edge cases, bounded log redaction and multi-process atomicity. Classify all unverified environments BLOCKED.
4. Document every dependency lock and pinned vulnerability DB; severity alone doesn't prove exploitability, but unknown or critical reachable issue fails closed until triaged.
5. Exposure policy: public GitHub only original research metadata and synthetic/authorized artifacts; no credentials, private code, raw malicious input, confidential errors, sessions, or unknown-license corpora.
6. No production release, paid test, automatic execution or download of massive corpora under this checkpoint. All engineering tests NOT_RUN.
