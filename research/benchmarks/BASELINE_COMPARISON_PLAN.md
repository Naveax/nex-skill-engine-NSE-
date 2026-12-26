# Nine baselines — comparison plan, NOT_RUN

Use exact task bundle and resource ceiling, same environment, permitted effects and independently frozen hidden verifier. Pin model/harness version, configuration and repository SHA. When native agent forces a different model or privileged system context, report as ecological comparison, not causal evidence. Avoid deliberately weak baselines: use recommended configuration and tune only on training split, equal tuning effort logged. Baseline configs not downloaded or run in this research.

| ID | System | Setup difference | Controlled / ecological |
|---|---|---|---|
| B01 | Standard OpenCode | Agent with stock supported tools and model policy; no added optimization | Controlled base |
| B02 | Standard Claude Code | Supported current native configuration, no NSE | Ecological if model/harness differ |
| B03 | Standard Codex | Supported current native configuration, no NSE | Ecological if model/harness differ |
| B04 | OpenCode + Tokonom | Verified V9 snapshot/adapter in documented mode; retain budget and gates | Same model/corpus policy; capture shadow vs active |
| B05 | OpenCode + classic skill library | Curated same corpus and standard progressive disclosure; no custom router/compiled execution | Controlled |
| B06 | OpenCode + optimized skill router | Same corpus and retrieval engine selected on training split; no compiled execution | Controlled |
| B07 | OpenCode + strongest verified OSS combination | Pinned compatible donors chosen by training-set results, no NSE modules | Controlled where feasible |
| B08 | OpenCode + NSE | NSE capability engine with adapter; existing baseline safety not disabled | Controlled; NOT_IMPLEMENTED |
| B09 | OpenCode + NSE + Tokonom | Shared policy authority with V9 guards; one ledger/reconciliation path | Controlled; NOT_IMPLEMENTED |

All 9 baseline statuses NOT_RUN. B08/B09 unavailable until implementation is separately authorized. B07 candidate combination cannot be fixed as strongest until independent benchmarks; choose by preregistered dev criteria, document alternatives. B02/B03 paid or proprietary access may be blocked; mark failures/permission explicitly, not simulated as PASS. B04 historical V9 local/fixture results are context, not a new run. Independent QA, real token billing and production proof remain UNKNOWN.

## Fairness controls

- Same task ID, initial commit/container (or native isolated host), clean mutable workspace, task prompt text (adapter wrappers accounted), hidden oracle and capability budget. Any wrapper/system-prompt/tool-schema token difference becomes measurement, not omitted.
- Match model and tokenizer whenever possible; model grade/fallback changes separate experimental factors. Log actual provider request and retry count; cap daily spend via authoritative guard and include failed dispatch costs.
- Classic library and optimized router same provenance-cleared corpus snapshot. Record source size, index overhead and configured top-k. No using target test solution as skill. Warm/cold cache cycles independently repeated.
- Compare native stock users' experience separately; do not hide inaccessible system prompts/real billing fields. Report unavailable as null, not assumed. No paid experiments authorized.
