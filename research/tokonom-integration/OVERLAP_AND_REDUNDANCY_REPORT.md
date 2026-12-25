# Overlap and redundancy

Do not replace Tokonom model policy with new skill routing. Skill router selects capabilities and deterministic operations; Tokonom retains model eligibility, reservation, cost ledger, retry/reconciliation and completion. Source review found scoped memory, read recipes, targeted reads, coalescing and deterministic decisions already present. New capabilities requiring proof: million-scale immutable multi-source registry, license/provenance gate per item, dedup graph, parser/IR, sandboxed script execution with capability tokens, multi-language symbol graph and verified workflow compilation. A source module or file name is not proof of feature completeness or live integration.

| External reference | Overlap | Decision |
|---|---|---|
| AST/LSP, Serena, tree-sitter | targeted read/context | EXTEND; test structural vs current read |
| RTK / output filters | tool-output shaping | BENCHMARK_REQUIRED; preserve diagnostics |
| Mem0 / Graphiti / Letta | scoped memory/solution records | EXTEND only if privacy and retrieval gains |
| LLMLingua | retrieval and output shaping | BENCHMARK_REQUIRED; preserve literal code, errors and policies |
| Template engines / Copier | templates | EXTEND typed catalog; no duplicate generator |
| LangGraph / DAG engines | local decision and recipes | MERGE design only; no new runtime until proven |
| FTS5/Tantivy/vector | hybrid retrieval | BENCHMARK_REQUIRED at 10k–1m |
| Scanner / sandbox | distinct supply chain boundary | EXTEND; never trust scanned content |
| Provider router / cache | existing budget, routing, ledger | KEEP, only narrowly reuse proven missing mechanisms |
