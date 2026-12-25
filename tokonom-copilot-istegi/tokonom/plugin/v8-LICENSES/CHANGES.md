# V8 adapted starter policy — provenance and change notes

Task: TV8-R-1225 (label TV8-1225). Read-only package input: `Tokonom-V8-20261225-50aab55b/core/policy.mjs`
(SHA-256 `38ba70d30041bb965561000fe4f5571b6e700083b070795dbc6ca428117311d`, 4,471 bytes; package
`SHA256SUMS` 6/6 verified). The input describes itself as dependency-free pure decision functions with
no IO/credentials/dispatch. No separate LICENSE file was present in the V8 package; it is user-provided
task input. `policy.reference.mjs` is a verbatim provenance copy kept only for audit/parity comparison and
is never imported by deployment/runtime code.

Adapted ports:
- `model-router/src/core/v8/policy.ts` — exact language/data-contract TypeScript port of `goUsage`,
  `sessionPlan`, `deferUntil`, `bundle`, `comparePairs` (60s freshness, 15% safety margin, 30k capsule
  ceiling, micro-unit comparePairs, allowlisted bundle kinds, max 4 per level, 16k units).
- `nexowire/plugins/tokonom/v8-policy.js` — dependency-free CommonJS port of the same five functions
  plus V8 advisory notification/local trust evaluation (default off, shadow records only, active isolated
  only, unknown identity/permission holds, no authority grant/raw content/network/model call).
- Tests: `model-router/tests/v23-tv8.test.ts`, `nexowire/tests/tv8_tokonom.test.cjs`, original starter
  `core/policy.test.mjs` 47/47 and parity comparison recorded under `exchange-v8/router/`.
Changes: portable TS/JS, extended callers (CLI/gateway/plugin/bridge), no IO added to pure policy,
unknown/missing evidence keeps/returns null/UNKNOWN rather than zero-filled savings.
