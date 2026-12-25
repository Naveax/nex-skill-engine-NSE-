# Storage and deduplication design

RAW: immutable local-only permitted archives, source paths and rights, original hashes, commit/receipt. OPTIMIZED: normalized frontmatter, body references, exact blob hash, semantic cluster, per-source provenance, format/version, dependency and indexes. EXECUTABLE: approved artifact hash, typed schemas/dependency and verifier evidence. Revocation invalidates executable index.

516 GB raw → 80 GB working is unverified: decimal ratio 6.45:1 (84.5% reduction). Not token reduction. Hypothetical 50% exact dedup followed by 3.225:1 compression achieves ratio only if data permits. RAW may still retain 516 GB. Measure compressed blobs, DB/index, WAL, filesystem overhead, temp rebuild peak and raw retention separately.

| Technology | Role | Evaluation |
|---|---|---|
| SQLite/FTS5 | catalog/full-text | durable tx, BM25, WAL, multilingual, concurrency |
| Tantivy | inverted index | build/update/reopen, BM25 recall, index generations |
| DuckDB/Parquet/Arrow | offline analytics/interchange | scans, group-by, overlap, not mutable registry |
| RocksDB/LMDB | ordered KV | write amplification, contention, recovery/compaction |
| LanceDB/Qdrant/FAISS/USearch/Chroma | vector search | exact reference, ANN recall, filtering, memory/update |
| CAS | immutable blobs | dedup, reference integrity, crash recovery |
| BLAKE3/SHA-256 | hash | SHA-256 manifest, compare throughput; never skip identity verification |
| Zstd/LZ4/delta | compression | ratio, decode latency, CPU, random access, corruption |
| Shared blob store | cross-corpus reuse | tenant ACL, dedup, no existence oracle |

Scales 10k/100k/250k/500k/1m records; 1/10/20/40/80/160/500+ GB if resources permit. Stratified real license-cleared sample vs synthetic load clearly separated. Same machine/filesystem, fixed seed/order randomization, 1k+ query requests per scale and five repeated runs. Cold vs warm cache explicitly defined, median/P95/P99/RSS/build throughput/index disk/recall/precision/stale generation/crash recovery. OOM/time limit BLOCKED; no extrapolated PASS.

Exact byte copies share hash but preserve every origin/license. Derived normalization has format version; original bytes retained. MinHash/LSH/embeddings shortlist near duplicates; manually judge and calibrate. Never auto-merge security-sensitive variants. Script AST comparison is candidate, not behavioral equivalence. Dependencies keyed by pinned lock digest. CAS GC mark/sweep with generation and grace period. No deletion simply to reach ratio.
