# V9 adapted starter policy - provenance and change notes

Task: TV9-R-1225 (label TV9-1225). Read-only package input: `Tokonom-V9-20261225-309c1b45/core/policy.mjs`
(SHA-256 `b2f859f6748ca9e99a2223f5a6dc1f00a51f5f6895949013a3e1c8f5db6c05c3`, 3,344 bytes; package `SHA256SUMS` 6/6 verified; starter `core/policy.test.mjs`
52/52 PASS). The input describes itself as offline reference functions with no execution, file access,
network, state mutation or authorization. No separate LICENSE file was present in the V9 package; it is
user-provided task input. `policy.reference.mjs` is a verbatim provenance copy kept only for audit/parity
comparison and is never imported by deployment/runtime code.

Adapted ports:
- `model-router/src/core/v9/policy.ts` - exact language/data-contract TypeScript port of `generate`,
  `results`, `nextStep`, `budget` (bounded unique GET/HEAD ops, stable id order, SHA-256 `tv9/v1 `
  fingerprint, strict source/status results with missing => NOT_RUN, precedence authority/uncertainty
  -> regression -> full acceptance -> failures/replan, integer micro-unit budget with reserve and
  verified local template path).
- `nexowire/plugins/tokonom/v9-policy.js` - dependency-free CommonJS port of the same four functions
  plus V9 advisory notification/local trust evaluation (default/invalid off, shadow records only,
  active isolated tests only, unknown identity/permission/uncertainty holds, regression rollback to
  preserved V8, missing price => no new paid work, no authority grant/raw content/network/model call).
- W01-W12 support modules (own project code, no external tool installed or invoked): generator/template
  store using the existing local TypeScript compiler AST, independent-oracle test generator, local
  evidence reporter, micro-unit cost/budget/retry guards, isolated mechanical fix adapter, shared
  analysis coordinator and V8 comparePairs feature gate, transport guard layered on preserved V8/V7.
- Tests: `model-router/tests/v23-tv9.test.ts`, `nexowire/tests/tv9_tokonom.test.cjs`, starter
  `core/policy.test.mjs` 52/52, and parity script under `exchange-v9/router/`.

Third-party reference tools listed in `03_KAYNAKLAR.md` (OpenAPI Generator, Orval, Hygen, Plop,
jscodeshift, ts-morph, EET, Done-But-Still-Working, cache paper) were considered but not downloaded,
installed, imported or executed: existing local TypeScript compiler/ports covered AST, generation and
mechanical edits in-project, eliminating external runtime/command/install dependencies.

Changes: portable TS/JS, extended callers (gateway/CLI/plugin/bridge), no IO added to pure policy;
unknown/missing evidence keeps/holds/returns null/UNKNOWN rather than zero-filled savings.
