# TV9-R-1225 — RERUN (yerel, ücretsiz, canlı ayar/ağ/ücretli test yok)

Tüm komutlar paket kökünden (`Tokonom-V9-20261225-309c1b45`) veya belirtilen çalışma dizininden çalıştırılır. `node_modules` yalnız `model-router` altındadır. V7/V8 teslimleri, V9 paket girdileri ve `exchange-v9/nex/**` salt okunurdur. `active` yalnız izole geçici test kopyalarında kullanılır.

## 1. V9 paket bütünlüğü ve starter
```powershell
# Paket kökü
# SHA256SUMS 6/6 doğrulaması (PowerShell)
$bad=0; Get-Content SHA256SUMS | ForEach-Object { $p=$_ -split '\s+',2; $rel=$p[1].TrimStart('*'); $h=(Get-FileHash -Algorithm SHA256 -LiteralPath $rel).Hash.ToLower(); if($h -ne $p[0].ToLower()){ $bad++ } }; "sha_bad=$bad"
node --test core\policy.test.mjs
node exchange-v9\router\experiments\run_policy_parity.mjs --out exchange-v9\router\evidence\policy_parity.json
```
Beklenen: `sha_bad=0`; starter **52/52 PASS**; parity **310/310 eşit** (starter `core/policy.mjs` ↔ Router `src/core/v9/policy.ts` ↔ Tokonom `v9-policy.js`); dağıtım paket klasörünü import etmez.

## 2. Model Router
```powershell
Set-Location "<workspace>\model-router"
npm run typecheck
npm run build
# Tam suite (V6C 13 + V7 20 + V8 16 + V9 14 = 521)
node --import tsx --test --test-concurrency=1 tests/*.test.ts
# Odaklı
node --import tsx --test tests/v23-tv9.test.ts
node --import tsx --test tests/v23-tv8.test.ts
node --import tsx --test tests/v23-tv7.test.ts
node --import tsx --test --test-concurrency=1 tests/v23-tv6c-r1.test.ts tests/v23-tv6c-r2.test.ts
```
Beklenen: typecheck 0; build exit 0 (`dist/cli.js` ~1.819.903 bayt, `dist/plugin/index.js` ~370.441 bayt); Router **521/521 PASS**; V9 **14/14**; V8 **16/16**; V7 **20/20**; V6C **13/13**. Eski SQLite yarışı (`PAYMENT_AUTHORITY_UNAVAILABLE` / `LEDGER_UNAVAILABLE`) geçici görülebilir; test atlanmaz/değiştirilmez, denemeler `exchange-v9/router/qa/` altında korunur.

V9 CLI örnekleri (Model Router cwd; girdiler `exchange-v9/router/evidence/cli/` altında):
```powershell
$ev = "..\Tokonom-V9-20261225-309c1b45\exchange-v9\router\evidence\cli"
node dist\cli.js v9 policy --file "$ev\input_policy.json" --out "$ev\policy_result.json"
node dist\cli.js v9 template --file "$ev\input_template.json" --out "$ev\template_result.json"
node dist\cli.js v9 allocation --file "$ev\input_allocation.json" --out "$ev\allocation_result.json"
node dist\cli.js v9 boundary --file "$ev\input_boundary.json" --out "$ev\boundary_result.json"
node dist\cli.js v9 cost --file "$ev\input_cost.json" --out "$ev\cost_result.json"
node dist\cli.js v9 fix --file "$ev\input_fix.json" --out "$ev\fix_result.json"
node dist\cli.js v9 analysis --file "$ev\input_analysis.json" --out "$ev\analysis_result.json"
node dist\cli.js v9 contract --file "$ev\input_contract.json" --out "$ev\contract_result.json"
```
Beklenen: **8/8 exit 0**; `policy_result` `cases.length=6`; `template_result.ok=true`; `allocation_result` `review cap 250`; `boundary_result` `stop-optional`; `cost_result` `known=true totalMicro=802`; `fix_result` `ok=true applied=true` (yalnız geçici `isolatedRoot`); `analysis_result` 64-hex fingerprint; `contract_result` `mode="off"` (active izole değil).

## 3. Tokonom
```powershell
Set-Location "<workspace>\nexowire"
node --test tests/*.test.cjs
python -B tests/ci_selftest.py
python -B scripts/ci.py --project-root . --json-out "<package>\exchange-v9\router\qa\tokonom_ci_report_v9.json"
```
Beklenen: **60/60 PASS** (V6/V6C/V7/V8 56 + V9 4); `ci_selftest: ALL PASS (30/30)`; CI **15 PASS / 0 FAIL / 1 opt-in SKIP**. `scripts/ci.py` yerel `STATE/security-audit.json` ve `research/router_eval/metrics.*` dosyalarını yenileyebilir (izlenen kaynak manifesti dışı, raporlandı).

## 4. W01–W12 ortak sürücü + negatif + V7/V8 regresyon
```powershell
# Paket kökü; --out YENİ/var olmayan dizin olmalı
node exchange-v9\router\experiments\run_w_shared.mjs --out <yeni-ayri-kanit-dizini>
node exchange-v9\router\experiments\run_v9_negative_checks.mjs --out exchange-v9\router\evidence\driver_negative_checks.json
node exchange-v9\nex\test_v9_adapter_negative.mjs   # NEX sahipli salt-okunur harness (cwd: exchange-v9\nex)
# V8 Z01–Z12 ve V7 Y01–Y10 koruma koşuları (çıktı yeni dizine; eski teslimler değişmez)
Set-Location ..\Tokonom-V8-20261225-50aab55b
node exchange-v8\router\experiments\run_z_shared.mjs --out ..\Tokonom-V9-20261225-309c1b45\exchange-v9\router\evidence\v8_regression
Set-Location ..\Tokonom-V7-20261225-f0d4df77
node exchange-v7\router\experiments\run_y_shared.mjs --out ..\Tokonom-V9-20261225-309c1b45\exchange-v9\router\evidence\v7_regression
```
Beklenen: **W01–W12 12/12 PASS** (`adapterMode: NEX_V9_ADAPTER`, `jointStatus: PASS`, `verifiedJointPass: 12`, `runId/timestamp` fixture'dan); driver negatif **20/20 ret**; NEX adaptör negatif **2/2 PASS**; V8 Z **12/12 PASS**; V7 Y **10/10 PASS**. NEX adaptörü yoksa sürücü W01–W11 bağımsız + W12 BLOCKED / PARTIAL / exit 3 üretir; sahte ortak PASS yok. NEX V9 runtime mevcut değilse launcher başlatılamazsa W vakaları BLOCKED olur (sahte PASS yok).

## 5. Eşleşmiş yerel benchmark
```powershell
# Paket kökü
node exchange-v9\router\experiments\run_v9_benchmark.mjs --out exchange-v9\router\BENCHMARK.json
```
Beklenen: **n=24** bağımsız yerel görev (V9 için 22 kabul edilebilir + 2 kasıtlı başarısız; 18 görev V8 ile ortak, 4 görev V9'a özgü; aynı kaynak/izin/girdi/kabul ölçütü); dört varyant `v8-cold`, `v8-warm`, `v9-cold`, `v9-warm`: V8 **18 kabul / 6 hata** (T14/T19/T21/T22 V8 karşılığı yok + T23/T24 kasıtlı hata), V9 **22 kabul / 2 hata** (T23/T24 kasıtlı hata); sıra değişimi aynı kabul/normalleşmiş sonuç; `featureOffChecks` **12/12**; model turu 0, sağlayıcı çağrısı 0, ücretli çağrı 0; local/estimated/real kolonları ayrı; tahmini mikro birim T07 fiyat bilinmediği için toplam `null/UNKNOWN`, bilinen kısım raporlanır; gerçek fatura/nakit/Go kotası/abonelik/token `UNKNOWN/null`; `comparePairs state=unknown` (modeled per-feature ayrı ve `modeledOnly:true`). Gerçek tasarruf iddiası yoktur.

## 6. Kanıt / kimlik / yama üretimi
```powershell
# Paket kökü
python -X utf8 exchange-v9\router\scripts\capture_start_identity.py   # yalnız yeni başlangıç kopyasında; mevcut start_identity.json'ı ezebilir, arşivde tutun
python -X utf8 exchange-v9\router\scripts\gen_source_identity_v9.py
python -X utf8 exchange-v9\router\scripts\collect_test_evidence_v9.py
# V8 taban kopyaları (PATCH.diff için; V7 salt-okunur taban + V8 PATCH, CRLF dönüşümü kapalı)
# 1) %TEMP%\v9-v8-baseline altına TV8_V7_BASELINE_DIR (varsayılan %TEMP%\tv8-v7-baseline) içindeki 4 dosyayı kopyalayın:
#    model-router/src/core/v19/gateway.ts, model-router/src/cli/index.ts, model-router/THIRD_PARTY_NOTICES, nexowire/plugins/tokonom/index.ts
# 2) git -C <kopya-kök> -c core.autocrlf=false apply --include=model-router/src/core/v19/gateway.ts --include=model-router/src/cli/index.ts --include=model-router/THIRD_PARTY_NOTICES --include=nexowire/plugins/tokonom/index.ts <V8-paket>\exchange-v8\router\PATCH.diff
python -X utf8 exchange-v9\router\scripts\gen_patch_v9.py
```
Beklenen: kaynak kimliği V8 **479/43** → V9 **493/46**; **+17 eklenen, 3 izlenen değiştirilen, 0 silinen**, ek `THIRD_PARTY_NOTICES` güncellemesi; V7/V8 teslim dosyaları değişmemiş; manifest 0 uyuşmazlık; `TEST_RESULTS.json overallStatus=PASS`; `PATCH.diff` yeni dosyalar dahil. `collect_test_evidence_v9.py` testleri yeniden koşar, geçici SQLite yarışında denemeleri korur. Start identity dosyası (`evidence/start_identity.json`) mevcut teslimde 2026-12-25T20:52:08Z anına aittir; yeniden çalıştırmak onu günceller, gerekirse önce kopyalayın.

## 7. Salt okunur sınırlar
V9 paket girdileri (`00_ORTAK.md`, `01_ROUTER.md`, `02_NEX.md`, `03_KAYNAKLAR.md`, `core/**`, `SHA256SUMS`, zip), `exchange-v9/nex/**`, `exchange-v8/**`, `exchange-v7/**`, `nex-work/**` yazılmaz. Canlı ayar/restart/deploy/merge/push, ücretli test, Batch API, canlı hesap/tarayıcı/ağ, fiziksel iki PC, bağımsız QA yoktur.
