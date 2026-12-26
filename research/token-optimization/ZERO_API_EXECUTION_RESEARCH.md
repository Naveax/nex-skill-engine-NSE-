# Zero-external-API execution

Define zero API tokens strictly as a verified task with external model API dispatch count 0 throughout routing, execution, and verification; model training/compile amortization, local inference, data downloads and local hardware costs remain separate. Exclude external nonmodel access where the offline promise requires it. No zero-token claim for existing paid cached request or local tool wrapping an external LLM.

| Task | Deterministic scope | Fallback trigger |
|---|---|---|
| Skill inventory and format analysis | static parse, exact hashes and metadata | unresolved source/license |
| Project skeleton | versioned template + explicit params + expected output | new spec/out-of-catalog feature |
| Rename/import/format | AST-based bounded rewrite with exact revision | semantic ambiguity/parser mismatch |
| Build/test/CI checks | preapproved command, pinned no-network dependency environment | missing toolchain, unsafe script, failed tests |
| Dependency updates | lockfile digest, offline tested artifact, explicit permitted versions | unpinned dependency/change ambiguity |
| Code retrieval | FTS/AST/LSP exact query, local vector optional | low/no confidence |
| Read/reuse | exact cached result with current verification, scoped policy | stale generation/unknown result |
| Domain workflow | fixed typed DAG and capability set | new effects or failed independent check |

Protocol: deny network egress on deterministic worker; instrument gateway and child processes; reconcile usage ledger; independent functional/security verifier and checksums; record CPU/RAM/time; compare paired model baseline. No production implementation or claimed success here — only research plan. Basis: https://github.com/huggingface/smolagents/blob/e31bf18292d54d7708759a6b026f88f7cf06b6cc/src/smolagents/local_python_executor.py#L1646-L1785; https://github.com/cloudflare/agents/blob/1e22659ab14a52762165c66f8b21deb13259fdd1/packages/agents/src/skills/runner.ts#L72-L136; https://github.com/zhuang-HE/skill-semantic-router/blob/828ead8b62a493a50aecc53690ab4e120771d80d/skill_router.py#L57-L287; https://github.com/copier-org/copier/blob/1511dd10af65826396c78ef32ac3fb4faa1944fa/copier/_main.py#L1291-L1518; https://github.com/sqlite/sqlite/blob/534d945ddbd5f51d67d070be11fae55804546566/ext/fts5/fts5_aux.c#L665-L790.
