# Executive summary

**Decision: PARTIAL / NO-GO for production implementation.** The most promising approach is not a massive prompt library but a local deterministic capability engine: only selected instruction context reaches a model; approved scripts, typed templates, AST transformations and known workflows execute locally with independent acceptance. Tokonom stays the authoritative budget, model routing, retry and completion layer.

## Key evidence

- GitSkills published a million-scale corpus; paper/data-card counts are not a local census. Skill-Venus, AgentSkillOS, SkillCenter, ASTRA and SkillMD-138K merit license/provenance-controlled sampling. A pinned sample of 20 repository trees has 2,751 skill document entries and 2,501 unique Git blob identities.
- SkillReducer reports reduced descriptions/bodies and best-case input savings, but preprocessing calls and faithfulness losses make indiscriminate large-scale LLM compilation inappropriate. SkillsBench token effects vary by model/task; improved success is different from reduced usage.
- Tokonom imported target files: 44/44 Git blob identity matches. Prior NEX V9 398/398 and router 521/521 suites are historical report claims, not freshly executed. Isolated joint W 12/12 is shared evidence, not twice the count. Real invoice, usage and live physical QA unknown/not run.
- Use exact dedup + lossless compression for disk, progressive disclosure and targeted reads for input, typed generators for output, verified local procedures for reasoning and dispatch, and actual billing data for cost.
- No transfer of protected/unknown-license code, no mass archives, no execution of untrusted skills and no paid API experiments. 0.30 USD/day incremental objective retained.

See machine-readable counts and coverage for actual scope. TOP_100 is an evidence-ranked review queue, not a claim of global technical superiority. All architecture decisions remain contingent on further evidence.
