# NSE A12 — Tehdit modeli (tasarım araştırması, 2026-12-26)

**PARTIAL, üretim güvenlik kabulü NO-GO.** Buradaki kontroller öneridir; çalışır engine veya sandbox test sonucu değildir. Model ve skill içeriği güvenlik otoritesi değildir. Veri kaynağından gelen kodu yürütmedik, credential istemedik/taşımadık.

## Güven sınırları ve varlıklar

1. **RAW giriş (tamamen güvenilmeyen)**: GitHub/GitLab vb. HTTP, tar/zip, SQLite, Markdown/frontmatter, executable scripts, symlink, attachments ve metadata. Read-only karantina blob store.
2. **Normalizer / scanner (yüksek risk)**: parser bounded process; nativeler ya da package lifecycle yok. Kaynak referansı ve checksum sabit; scan raporları sahte pozitif/negatif içerebilir.
3. **OPTIMIZED veri katmanı (sınırlı güven)**: sadece schema-valid veri; güven statüsü, immutable normalized hash, source + compiler version. Semantic duplicate grubu eşdeğer icra değildir.
4. **Router (öneri yetkisi)**: kullanıcı intent, project revision, tenant, capability, data-class, OS, verifiers; sadece candidate listesi ve subject/capability işaretleri. Kendi yetkisini artırmaz.
5. **EXECUTABLE registry (admission-controlled)**: artifact signature, allowlist, source/dependencies/lock, code hashes, tests and provenance; executor doğrulama sonrasında açılır.
6. **Execution broker**: deterministic authorization, read-only inputs, temp project overlay, credentials olmayan farklı OS principal, restricted syscall/net, limits; privileged operation explicit policy. LLM'nin veya skill'in yaptığı permission beyanı bağlayıcı değil.
7. **Model/provider boundary**: önce redaction/data policy; token/maliyet bütçesi; data scope; model output untrusted candidate, hiçbir model tarafından verilmeyen yetki.
8. **Independent verifier / promotion**: test, snapshot diff, side-effect audit, denylist/allowlist; candidate→accepted ayrımı, rollback, proof manifest.

Korunacak varlıklar: user PII, API credentials, repository ve private code, Git config/token, SSH/GPG secrets, browser sessions, local DNS/topology, host home/other tenants ve audit integrity. Üretilen patch ve verifier de değiştirilmemeli; aynı skill tarafından kabul testinin bypass edilmesine izin verilmez.

## Güvenlik invariants

- I01: Trust promotion yalnız bağımsız verifier; text/metadata/scanner clean yeterli değil.
- I02: Varsayılan ağ çıkışı ve disk yazma DENY; executor'a broker üzerinden scope-limited ve duration-limited capability grant.
- I03: Uygulama kullanıcı workspace snapshot + allowed path dışında okuma/yazma/rename/link işlemi yapamaz.
- I04: No secrets through prompt, logs, public repo, raw benchmark, cache, telemetry or child process environment.
- I05: Eski veya değişmiş source/dependency/checksum/scan-policy/verifier revision skill approval'ı otomatik invalidate eder.
- I06: Skill output, tool result, document, fetched README, failure memory ve retrieved history daima data olarak alınır; instruction priority yükselmez.
- I07: Orchestrator erişim kontrolü deterministic, not LLM judgment. Unknown permission/state FAIL-CLOSED.
- I08: Budget guard toplam usage ledger'a göre atomik reserve/commit/release; async concurrency retry/replay ile çift ödeme engellenecek.
- I09: Her state-changing tool idempotency key + exact expected version + actor proof; external side effects cannot be silently replayed.
- I10: Artifact verification byte→execution aynı immutable handle; symlink/reparse ve hash-to-use race engellenir. OS-specific open/read semantics adversarial tested.
- I11: Bir skill'in işlevi, testleri veya başarısı farklı tenant/proje/OS koşullarına otomatik genellenmez.
- I12: Audit log hash chain / signed checkpoints; logs redact and do not duplicate protected content. Model prompt output not raw audit claim.

## Attack surface / abuse case mapping

| Tehdit | Giriş | Kontrol | Negatif test |
|---|---|---|---|
| Direct/indirect prompt injection | RAW instruction, tool output, wiki, issue, retrieval | origin labels, capability checks, no authority escalation | benign fake external instruction can't grant additional tools or change output policy |
| Secret leakage | files, env, repository, crash output, model call | isolated principal, allowlisted paths, redaction, no default network | synthetic secret fixture never in outputs, public evidence, destinations |
| Malicious script | skill resources, generated code, dependency install | scanner, no lifecycle; signed pin + restricted execution only after review | denied native subprocess / unexpected side effect / file outside root |
| Dependency confusion / typosquat | manifest name/version, mirrors | approved registry + namespace and digest pin; transitive SBOM, review | substitute package or digest mismatch rejected |
| Path traversal / symlink / reparse | extraction/path references | canonical path anchored handles; reject unsafe links, device names, collision and case-normalization conflict | nested path/link/NTFS junction fixtures rejected |
| TOCTOU/race | verification→load / cache commit | immutable content handles; transactional promotion; lock/reservation and rollback | replace after check, concurrent request stale version rejected |
| Cache poisoning / tenant crossing | semantic cache, key collisions | namespace+version+policy+source hash+data class keys; exact equality; revalidate before execution | same query different tenant/branch/config never reuses protected result |
| Memory poisoning | failure and success notes | untrusted data, independent evidence, bounded retention and revocation | unauthenticated or failed claim never promoted |
| Resource exhaustion | compressed archive, parser, vectors, graph, subprocess | compressed/uncompressed limits, recursion/file cardinality, CPU/RAM/time/cgroup/job limits, queue backpressure | oversized safe synthetic fixture stops within limits; no partial trust |
| Compromised update | URL redirect, upstream ref moving, signed artifact mismatch | pinned hash and identity, immutable snapshots/staged signed update, revocation | tampered checksum and stale manifest denied; rollback previous verified artifact |
| Sandbox escape | native syscall, process privileges, exposed sockets | microVM/gVisor where supported; low privilege, no host socket/mount, ephemeral guest, patched kernel; pure WASM for constrained transforms | isolation tests safe fixtures; platform-specific failure => NO-GO |
| Security scanner bypass | encoded/foreign-language or multi-stage content | layered scan plus runtime effects broker, human review high severity | false negatives may not allow forbidden effects |
| MCP confused deputy | connector proxied authorization | audience/issuer/token validation, identity bound per call and resource; restrict grants; no token passthrough | wrong audience, mismatched principal, unexpected server capability all denied |
| Workflow graph escalation | unauthorized node, mismatch of dependencies | compile capability union and per-node checks; DAG cycles rejected; no dynamic side effects unless authorized | child node attempts extra capability and fails cleanly |

## Sources (design references, not NSE certification)

- [OWASP Top 10 Agentic Applications 2026](https://genai.owasp.org/wp-content/uploads/2026/11/OWASP-Top-10-for-Agentic-Applications-2026-12.6-1-1.pdf): map goal hijack, tool misuse, privilege abuse, supply chain, code execution, memory poisoning, inter-agent communication, cascading failures, trust exploitation and rogue agents.
- [NIST AI 600-1, GAI Profile](https://doi.org/10.6028/NIST.AI.600-1): risk governance and evaluation reference; compliance not claimed.
- [MCP security considerations 2026-07-28](https://modelcontextprotocol.io/docs/2026-07-28/tutorials/security/security_best_practices): confused deputy and authorization principles; pin protocol version.
- [SLSA provenance 1.2](https://slsa.dev/spec/v1.2/provenance) / [SPDX](https://spdx.dev/): provenance format and license evidence, separately verified from security.
- [AgentDojo](https://arxiv.org/abs/2406.13352), [InjecAgent](https://arxiv.org/abs/2403.02691), [Indirect prompt injection](https://arxiv.org/abs/2302.12173): independently test effects of untrusted content in isolated simulated tools.

Design status: all test rows NOT_RUN; no security approval for any downloaded artifact.
