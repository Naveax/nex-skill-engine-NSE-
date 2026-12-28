# Token efficiency Wave 8 — 2026-12-28

## Scope
- Branch baseline 63b47a27d3d68cd5679d1b9f2e938f8cb5b611b1; main 41f662796f8e295d01503eb083c4781390fd233e. Add-only research, no runtime/production changes.
- 520/520 bounded resume tasks returned OK; 273 reached last page, 247 remain partial. 311 of 1168 cumulative panels not complete; observed 43991 directed follow edges and 25066 unique repository names on public profiles plus search. These are metadata observations, not code review. 292 accounts attempted; 28,076 observed social account handles are not fully investigated. Original seed showhe-dev follow/follower/star tabs not confirmed; no speculation. GitHub search stopped on secondary rate limit. Nine seeds have all four panels complete.
- 793 prior candidates triaged; 125 new candidates (9 strong); 71 repository commits; 70 with files; 143 retrieved file records; 56 ranked mechanism/gate records; 16 dataset references. Source SHA and ranges are preserved; not all are distinct ideas or new vs past waves.

## Critical negative evidence
- TokenSave proxy v0.1 reported cost increase despite smaller snapshot; v0.2 TOC 4–30% lower cost in reported browser tasks, −99% raw snapshot tokens. 94 runs / 7 tasks. Blender ordinary tasks 72 runs, small effects/noise; do not generalize.
- CodeGraph 37-cell matrix: 159→38 reads, 321→189 tool calls, $13.8→$15.4 short-task model cost (+11.6%); separate three-turn test residual retrieval occupancy 82% higher, not 82% lower. Historical parser issue explicitly documented. Route conditionally, track stock and flow.
- CocoMem BEAM 10M Opus row: no-path 0.220/$0.017; indexed 0.673/$0.121; raw-known-path 0.713/$0.239. Lower cost than raw-known baseline but quality lower; more expensive than no-path. Reproduce with equal tasks and invoice.
- Loom 91% fewer reader prompt tokens excludes memory construction; separate coding-agent benchmark reports 20% lower model cost excluding infra. 94% vs 90% descriptive on 100 paired questions; not a full pipeline savings claim.
- ALFWorld Qwen3.5-9B 285 games under step cap: 46.8% no memory, 48.7% placebo, 67.8% random same-type, 75.9% similar; 134 unseen 37.3/35.8/60.9/67.2%. Task success, not token savings; longer cap reduces differences; room imbalance.
- TONL 89→49 token example is not a workload benchmark. DCP reversible pruning plus exact full history; Pi Boomerang retrospective summaries; xRAG learned model-specific representation; LLM-TLDR archived and 95% claim not verified. GSD 2 moved to open-gsd/gsd-pi.

## Open work / limits
- 247 continued panels still capped; other incomplete/404/unconfirmed panels remain. Social graph can expand indefinitely. No claim all GitHub or all neighbors were examined. Metadata candidates remain unpinned; no source/dataset execution, benchmark, code implementation, or production acceptance. Recheck source licenses and revisions before implementation. External dataset links only; no bulk personal/social data exported. Source-specific results are author reports, not independently reproduced.
