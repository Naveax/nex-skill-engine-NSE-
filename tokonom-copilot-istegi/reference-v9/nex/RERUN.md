# TV9-N-1225 — RERUN (NEX MultiChat V9)

Tüm komutlar yerel/izoledir: geçici loopback + sahte yerel sağlayıcı. Canlı servis/ayar, gerçek tarayıcı/hesap/pano, ikinci fiziksel PC, harici ağ, ücretli test, Batch API veya deploy/push/merge yoktur. `cwd` aksi belirtilmedikçe `C:\Users\umut\Documents\Varsayılan Proje\nex-work\autopilot\sidecar`.

## 1. NEX test/check
```powershell
cd "C:\Users\umut\Documents\Varsayılan Proje\nex-work\autopilot\sidecar"
npm run check     # exit 0: 66 kaynak kontrolü -> exchange-v9/nex/evidence/npm-check.txt
npm test          # exit 0: 398/398 (V8/V7/V6C/V5 300 + V9 98) -> evidence/npm-test.txt
node --test --test-reporter=spec test/v9-policy.test.mjs test/v9-contract.test.mjs test/v9-templates-report.test.mjs test/v9-control.test.mjs test/v9-patch-analysis.test.mjs test/v9-w-scenarios.test.mjs  # exit 0: 98/98 -> evidence/v9-tests.txt
node test/harness/v9-benchmark.mjs --out "..\..\..\Tokonom-V9-20261225-309c1b45\exchange-v9\nex\BENCHMARK.json"  # exit 0: 16 varyant x 20 eşleşmiş bağımsız görev -> evidence/benchmark-stdout.txt
```

## 2. exchange-v9/nex kanıt komutları
```powershell
cd "C:\Users\umut\Documents\Varsayılan Proje\Tokonom-V9-20261225-309c1b45\exchange-v9\nex"
node --test --test-reporter=spec test_v9_adapter_negative.mjs   # exit 0: 2/2 -> evidence/adapter-negative.txt
node run_v9_policy_parity.mjs                                   # exit 0: 56/56 parity vs read-only core/policy.mjs -> evidence/policy_parity.json
node run_w_nex_e2e.mjs                                          # exit 0: W01-W12 NEX-sınırı 12/12 -> evidence/w_nex_results.json
node run_v8_preserved_check.mjs                                 # exit 0: V8 Z01-Z12 adaptör zinciri 12/12 (V8 package read-only) -> evidence/v8_preserved_z_adapter_check.json
node build_w_report.mjs                                         # exit 0: W03 tek-makine raporu/matris -> EVIDENCE_REPORT.md + evidence/w03_report.json
node run_v9_adapter_check.mjs                                   # exit 0: Router V9 köprüsü yayımlandıysa W01-W12 ortak 12/12 -> evidence/w_adapter_check.json
```
- `run_v9_adapter_check.mjs` Router köprüsü (`exchange-v9/router/compat/nex_v9_bridge.mjs`) yoksa **exit 1 / BLOCKED** verir (sahte ortak PASS yoktur); yayımlanmış köprü + `run_w_shared.mjs` ile bu koşuda **exit 0, W01–W12 ortak 12/12 PASS** (`runId=tv9-nex-adapter-1798233370261`) üretti. Router'ın kendi sürücüsü NEX tarafından ikinci kez başlatılmaz; referans `../router/evidence/w_shared_run_3/w_shared_results.json` PASS 12/12.
- Router sahipli sürücü (yalnız Router yayımladıysa; yeni/var olmayan `--out` dizini): `node exchange-v9/router/experiments/run_w_shared.mjs --out <yeni-ayri-dizin>` → `<out>/z_shared_results.json`.

## 3. Paket bütünlükleri (salt okunur)
```powershell
# V9 paket SHA256SUMS 6/6 -> evidence/v9-package-sha256.txt
cd "C:\Users\umut\Documents\Varsayılan Proje\Tokonom-V9-20261225-309c1b45"; (Get-Content SHA256SUMS) | ...
# V8 paket 6/6 -> evidence/v8-package-sha256.txt; V7 paket 50/50 -> evidence/v7-package-sha256.txt
```

## 4. Ortam değişkenleri (yalnız izole test)
- `NEX_AP_V9_MODE=off|shadow|active` (varsayılan/geçersiz `off`; `active` yalnız `NEX_AP_V6_MODE=isolated`).
- `NEX_AP_V9_DISABLED_FEATURES=contract,templates,report,budget,completion,cost,retry,fix,analysis`.
- `NEX_AP_V9_SOURCE_ALIAS`, `NEX_AP_V9_SOURCE_COMMIT`, `NEX_AP_V9_RUN_ID` (yerel kaynak kimliği; rapor için zorunlu), `NEX_AP_V9_TEMPLATE_DIR`, `NEX_AP_V9_FIX_ROOT`, `NEX_AP_V9_ANALYSIS_FILE`, `NEX_AP_V9_ANALYSIS_TTL_MS`, `NEX_AP_V9_MAX_RETRIES`, `NEX_AP_V9_OFFLINE`.
- Canlı `NEX_AP_*` ayarına dokunulmadı; kalıcı servis restart/deploy yoktur.

## 5. Kanıt envanteri
`evidence/`: `npm-check.txt`, `npm-test.txt`, `v9-tests.txt`, `policy_parity.json`, `policy-parity-stdout.txt`, `v9-package-sha256.txt`, `v8-package-sha256.txt`, `v7-package-sha256.txt`, `v8_preserved_z_adapter_check.json`, `v8-preserved-stdout.txt`, `adapter-negative.txt`, `w_nex_results.json`, `w-nex-e2e-stdout.txt`, `w_adapter_check.json`, `adapter-check-stdout.txt`, `w03_report.json`, `benchmark-stdout.txt`, `benchmark-stderr.txt`. Üst dizin: `HANDOFF.md`, `AGENT_REPORT.md`, `EVIDENCE_REPORT.md`, `FEATURES.json`, `TEST_RESULTS.json`, `BENCHMARK.json`, `PATCH.diff`, `ROLLBACK.md`, `RERUN.md`, `SOURCE_IDENTITY.json`, `MANIFEST.json`, `DONOR_MAP_V9.md`.
