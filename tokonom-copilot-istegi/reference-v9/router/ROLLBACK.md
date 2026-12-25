# TV9-R-1225 — ROLLBACK (V9 → V8, V7/V6C preserved)

**Varsayılan zaten `off`'tur.** Üretim ayarına, canlı servise/hesaba/tarayıcıya dokunulmadı. V7 (`Tokonom-V7-20261225-f0d4df77/exchange-v7/**`) ve V8 (`Tokonom-V8-20261225-50aab55b/exchange-v8/**`) teslimleri değiştirilmedi; başlangıç ve bitişte dosya hash'leri doğrulandı (`SOURCE_IDENTITY.json.preservedDeliveries`).

## 1. Davranışsal geri alma (config/opsiyon; canlı ayar yok)
- **Router:** `MODEL_ROUTER_V9_MODE=off` (varsayılan; tanımsız/geçersiz değer de off). `createV9PreCallGuard` off iken V8/V7 guard sonucunu **birebir** döndürür; `v9` alanı yoktur; `gateway.ts` V7/V8/V6C alanlarını değiştirmez (testler: `v23-tv9.test.ts` transport + real gateway; bridge W12).
- **Active yalnız izole test:** `active` için `isolatedTest:true` veya `MODEL_ROUTER_V9_ISOLATED_TEST=1`; aksi halde off'a düşer. NEX `active` yalnız `NEX_AP_V6_MODE=isolated` (izole launcher) ile; aksi halde shadow/off.
- **NEX:** `NEX_AP_V9_MODE=off` (varsayılan). `EXCHANGE-v9/nex/**` NEX sahipli salt okunur; Router bu klasöre yazmadı.
- **Tokonom:** `tokonomV9` opsiyonu yok/`false` (varsayılan). Mod off/seçenek yokken V9 hook'u kayıtlı değildir; `tokonomV9` alanları yalnız opt-in olduğunda `plugin.loaded`'a eklenir; V7/V8 hook'ları/sayıları korunur (`tv9_tokonom.test.cjs`: default hookCount 1, off aynı, active-noiso off'a düşer).
- **W12 kuralı:** Kalite/güvenlik kaybı → `V9FeatureGate` yalnız sorunlu özelliği anında disable eder; kalıcı ekonomik gerileme → karantina; yeterli örnek yoksa otomatik aktivasyon yok; `evaluateV9Rollback` / `V9FeatureGate.rollbackToV8()` → `v9Mode:"off"`, `v8Preserved:true`, `liveConfigTouched:false`. Router doğrulanmış regresyonda `v9` alanı olmadan V8 yoluna döner; NEX `rollback-v8`/rollback-guard `v8c`'ye düşer (`evidence/w_shared_results.json#W12`).
- **Örnek:** `integration/v9-rollback.example.json`.

## 2. Kaynak düzeyinde geri alma (yalnız gerekirse; önce arşivleyin)
1. `PATCH.diff` V8 tabanına göre V9 değişikliklerini içerir (4 mevcut dosya + 17 kaynak/test/lisans dosyası + `exchange-v9/router/**`). V8 taban kopyaları `TV9_V8_BASELINE_DIR` (varsayılan `%TEMP%/v9-v8-baseline`) üzerinden `RERUN.md` §6'daki adımla yeniden üretilebilir; V8 kaynak hash'leri `evidence/source_manifest_before.json` (479/43) ile doğrulanır.
2. Değiştirilen mevcut dosyalar: `model-router/src/core/v19/gateway.ts` (yalnız opsiyonel `v9` alanı/parse), `model-router/src/cli/index.ts` (yalnız `cmdV9`/`v9` komutu), `model-router/THIRD_PARTY_NOTICES` (yalnız V9 provenance bölümü), `nexowire/plugins/tokonom/index.ts` (yalnız opt-in `tokonomV9` yükleyici/hook). Bu dosyaları V8 kopyalarıyla değiştirmek V8/V7 davranışını birebir geri getirir.
3. Yeni V9 dosyalarını kaldırın: `model-router/src/core/v9/*`, `model-router/tests/v23-tv9.test.ts`, `model-router/tests/fixtures/v9-independent-oracle.json`, `model-router/third_party/v9/*`, `nexowire/plugins/tokonom/v9-policy.js`, `nexowire/plugins/tokonom/v9-LICENSES/*`, `nexowire/tests/tv9_tokonom.test.cjs`. `package.json` V9'da değişmedi.
4. `npm --prefix "<model-router>" run build` ile dist'i yeniden üretin (V8 dist `dist/cli.js` 1.734.762 / `dist/plugin/index.js` 369.824 bayt; V8 `SOURCE_IDENTITY.json`).
5. `exchange-v9/router/**` kanıt/dokümanlarını silmek yerine arşivleyin. `exchange-v7/**`, `exchange-v8/**`, `exchange-v9/nex/**`, `nex-work/**`, V9 paket girdileri (`Tokonom-V9-20261225-309c1b45/**`) salt okunur; geri almada dokunmayın.

## 3. Doğrulama
- `v23-tv9.test.ts` transport: V9 off = V8 guard sonucu byte-eşit, `v9` alanı yok; gateway entegrasyon testi V7/V8 alanlarını korur.
- V8 Z01–Z12 regresyon: `evidence/v8_regression/z_shared_results.json` **12/12 PASS** (`NEX_V8_ADAPTER`); V7 Y01–Y10 regresyonu: `evidence/v7_regression/y_shared_results.json` **10/10 PASS**.
- Router tam suite **521/521 PASS** (V6C 13 + V7 20 + V8 16 + V9 14 dahil); Tokonom **60/60 PASS** (V6/V6C/V7/V8 + V9 4); `exchange-v9/router/TEST_RESULTS.json`.
- Gerçek fatura/USD/Go kotası/tasarruf **UNKNOWN**; canlı/ücretli test yok; aktivasyon yapılmadı.

## 4. Kanıt
`ROLLBACK.md`, `integration/v9-rollback.example.json`, `evidence/w_shared_results.json#W12`, `evidence/v8_regression/z_shared_results.json`, `evidence/v7_regression/y_shared_results.json`, `SOURCE_IDENTITY.json`.
