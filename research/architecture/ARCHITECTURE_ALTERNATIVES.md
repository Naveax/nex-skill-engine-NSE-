# NSE architecture alternatives — research checkpoint

No benchmark, pilot, production execution or complete global saturation has been achieved.

| Alternative | What it runs | Main risk | Decision |
|---|---|---|---|
| Markdown library + search | FTS/BM25 → top-k → skill instructions | Model still writes/reasons; injection | Baseline |
| Vector-first agent | local embeddings/ANN + LLM planning | semantic false positives, extra calls | Compare hybrid stage |
| Deterministic capability kernel | typed registry, rules/AST, templates, signed DAG, sandbox; fallback | authoring cost and narrow applicability | Preferred hypothesis |
| Learned skill mining | trajectory extraction/compression | expensive compilation, poisoned feedback | Offline experiment only |
| Distributed services | separate index/store/runner | operational overhead, IPC/auth races | Defer until measured |
| Tokonom-only | existing guards, retrieval, templates, model routing | no global corpus scaling proof | Required baseline, retain guards |

Decision: modular in-process core and separate isolated executor initially; no winner before matched task tests. Quality, independent verification and security precede savings.

| Component | Rust | Python | TS/Node | Go | C++ | Provisional |
|---|---|---|---|---|---|---|
| Collector | typed, low overhead | rich API/data ecosystem | existing integration | concurrency | maintenance effort | Rust/Python compare |
| Index/CAS | Tantivy/hash crates | bindings | SQLite | mature IO | wrappers | Rust candidate with SQLite |
| Parser/IR | typed invariants | prototype | existing contracts | typed | memory hazards | Rust + JSON schema |
| Embedding | ONNX bindings | research ecosystem | bindings | model support varies | native runtime | isolated ONNX; Python experiments |
| Gateway | native | asyncio | Tokonom integration | simple IPC | not necessary | thin TS adapter |
| Sandbox | OS APIs | prototype | not Node process alone | OS integration | memory risk | Rust/Go + OS isolation |

Do not assert language performance without same workload and platform. No unnecessary microservices.
