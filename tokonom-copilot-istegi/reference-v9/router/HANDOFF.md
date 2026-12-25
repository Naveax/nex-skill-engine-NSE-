# TV9-R-1225 — Router ↔ NEX V9 HANDOFF (erken yayım)

**Görev:** TV9-R-1225 · **Etiket:** `TV9-1225` · **Korunan:** V7 teslimi `Tokonom-V7-20261225-f0d4df77`, V8 teslimi `Tokonom-V8-20261225-50aab55b` (kaynak tabanı 479/43).
**Yazma alanı:** yalnız `model-router/**`, `nexowire/plugins/tokonom/**` ve `Tokonom-V9-20261225-309c1b45/exchange-v9/router/**`.
**Politika:** canlı ayar/servis/restart/deploy/merge/push, ücretli test, gerçek sağlayıcı/hesap/tarayıcı/pano, harici ağ, NEX yazımı, Batch API **yok**. Gerçek fatura/token/USD/Go kotası/tasarruf **UNKNOWN** / **NOT_RUN**.

## 1. Arayüz sözleşmesi (V8/V7 korunur)
- **Handshake:** iki taraf da desteklerse `tv9.router_nex_handshake.v1`, `contractVersion:"9.0"`, `run:"TV9-1225"`. V8 `tv8.router_nex_handshake.v1`/`8.0`, V7 `7.0` ve V6C davranışı birebir korunur. V9 bilmeyen eş → `v9` alanı olmadan V8/V7 yolu.
- **Opsiyonel V9 bildirimi:**
  `{"v":9,"run":"TV9-1225","mode":"shadow","action":"baseline","reason":"missing_evidence","cap":null}`
  - `mode`: `off|shadow|active`; varsayılan/geçersiz **off**; `MODEL_ROUTER_V9_MODE` / `NEX_AP_V9_MODE`; `active` yalnız izole geçici test kopyasında.
  - `action`: `baseline|local|review|hold|replan|stop-optional|rollback-v8`; `cap` negatif olmayan tamsayı veya `null`, yalnız öneri.
  - Bildirim/kimlik/izin/bütçe/kaynak/onay/teslim yetkisi **vermez**. Öncelik: yetki + belirsiz yan etki → gerileme → kabul/bütçe. Eksik fiyat = yeni ücretli iş yok.
- **Yeni core:** `model-router/src/core/v9/` (`policy.ts`, `contract.ts`, `generator.ts`, `testsGen.ts`, `results.ts`, `nextStepBudget.ts`, `mechanicalFix.ts`, `analysis.ts`, `transport.ts`, `index.ts`). Starter `core/policy.mjs` işlevleri (`generate`, `results`, `nextStep`, `budget`) birebir port edilir; dağıtım paket klasörüne çalışma zamanı bağımlılığı yoktur.

## 2. W01–W12 eşlemesi (uygulanacak)
| Vaka | Router modülü | Özet |
|---|---|---|
| W01 | `generator.ts` | Aynı API sözleşmesi farklı sırada aynı çıktı; yol kaçışı/güvensiz tanım ret; GET/HEAD; mevcut yetki korunur |
| W02 | `testsGen.ts` | Sınır/hata/yetki/eski sürüm testleri; bağımsız altın oracle; kusurlu sürüm yakalanır |
| W03 | `results.ts` | Tekrarlanabilir yerel rapor; eksik/çift/eski/uydurma kanıttan başarı yok |
| W04 | `nextStepBudget.ts` + `policy.ts` | Tam kabulde yalnız isteğe bağlı turlar durur; iki yeşil test yetmez |
| W05 | `nextStepBudget.ts` + `policy.ts` | Çıktı bütçesi rezervi korur; düşük bütçede yarım yama/sessiz kırpma yok |
| W06 | `generator.ts` | Şablon deposu izin listesi/sürüm/lisans/AST/digest; sürüm değişince cache iptal; elle düzenlenen korunur |
| W07 | `mechanicalFix.ts` | İzinli TS/lint mekanik düzeltme; izole kopya, AST önkoşul, idempotans, typecheck+regresyon; güvenlik/auth/veri modeli/iş kuralı değişmez |
| W08 | `analysis.ts` | Kapsamlı parmak izi; tek sahip + bekleyici birleştirme; bilinmeyen uzak işe ikinci yazma yok |
| W09 | `generator.ts` | API dokümanı ↔ uygulama sapması; gizli alanlar sızmaz |
| W10 | `nextStepBudget.ts` | Üretim+doğrulama+cache+kurtarma aynı mikro birimde; muhakeme çift sayılmaz; bilinmeyen `null` |
| W11 | `nextStepBudget.ts` | Aynı hatada sınırlı tekrar; yeni revizyon yeni değerlendirme; kayıp ACK'de çift gönderim yok; başarısız işler toplamda |
| W12 | `analysis.ts` + `contract.ts` + `transport.ts` | Net kayıp/kalite gerilemesinde sorunlu özellik kapanır; V8 dönüşü, off/shadow doğrulanır |

## 3. Gerçek akış bağlantısı
- `gateway.ts`: opsiyonel `v9` alanı V7/V8 alanları korunarak eklenir; `off` iken byte-eşit.
- CLI: `mr v9 ...` (`MODEL_ROUTER_V9_MODE`).
- Tokonom: `nexowire/plugins/tokonom/v9-policy.js` + varsayılan kapalı `tokonomV9` hook'ları; V8/V7 hook sayıları/davranışı değişmez.
- Ortak sürücü: `exchange-v9/router/experiments/run_w_shared.mjs --out <yeni-dizin>` → `exchange-v9/nex/v9_adapter.mjs` → `exchange-v9/router/compat/nex_v9_bridge.mjs` → gerçek Router V9 çekirdeği + korunmuş V7/V8 guard + gerçek izole NEX launcher/handler'ları (geçici loopback, sahte yerel sağlayıcı). Adaptör yoksa bağımsız Router kanıtı; W12/BLOCKED işaretlenir, sahte ortak PASS yok.

## 4. Kanıt ve teslim
- `exchange-v9/router/` altında: bu `HANDOFF.md`, `AGENT_REPORT.md`, `FEATURES.json`, `TEST_RESULTS.json`, `BENCHMARK.json`, `PATCH.diff` (yeni dosyalar dahil), `ROLLBACK.md`, `RERUN.md`, `SOURCE_IDENTITY.json`, `DONOR_MAP.md`, `evidence/`, `qa/`, `licenses/`, `compat/`, `experiments/`, `scripts/`.
- 20+ eşleşmiş yerel görev V8 vs V9: soğuk/sıcak, sıra değişimi, her özellik tek tek kapalı, en az bir başarısız örnek; yerel/tahmini/gerçek sütunlar ayrı; Go kotası/nakit/token/abonelik ayrı; eksik veri `UNKNOWN`.

## 5. Sonuçlar (2026-12-25/26)

- **W01–W12 ortak koşu:** `PASS` **12/12**, `adapterMode: NEX_V9_ADAPTER`, `source: TV9-1225`, `runId: tv9-w-20261225211442-27116`, `timestamp: 2026-12-25T21:14:42.761Z`, `revision: 1`, `contractVersion: 9.0`, `jointStatus: PASS`, `verifiedJointPass: 12`, `driverValidation.ok: true`. Zincir: sürücü → `exchange-v9/nex/v9_adapter.mjs` (salt okunur) → `exchange-v9/router/compat/nex_v9_bridge.mjs` → gerçek Router V9 çekirdeği + korunmuş V8/V7 guard + gerçek izole NEX launcher/handler'ları (geçici loopback, sahte yerel sağlayıcı, `v6-mode isolated` + `v9-mode active` yalnız geçici runtime). Kanıt: `evidence/w_shared_results.json` (kopya `evidence/w_shared_run_3/w_shared_results.json`; ilk teşhis `w_shared_run_1`, `w_shared_run_2` korunur). Driver negatif **20/20 ret** (`evidence/driver_negative_checks.json`); NEX adaptör negatif **2/2 PASS** (`qa/nex_v9_adapter_negative.txt`).
- **Policy/port:** starter `core/policy.mjs` testleri **52/52**; starter ↔ Router TS ↔ Tokonom JS parite **310/310 eşit** (`evidence/policy_parity.json`); dağıtım paket girdi klasörünü import etmez.
- **Testler:** Router typecheck 0; build exit 0 (`dist/cli.js` 1.819.903 bayt, `dist/plugin/index.js` 370.441 bayt); tam suite **521/521 PASS** (V6C 13 + V7 20 + V8 16 + V9 14); Tokonom **60/60 PASS** (V6/V6C/V7/V8 56 + V9 4); `ci_selftest` **30/30**; Tokonom CI **15 PASS / 0 FAIL / 1 opt-in SKIP**; CLI `mr v9` **8/8 exit 0 + beklenen çıktı**; V8 Z **12/12 PASS**; V7 Y **10/10 PASS**. Ayrıntı: `TEST_RESULTS.json`.
- **24 bağımsız yerel görev benchmark (V8 vs V9):** aynı kaynak/izin/girdi/kabul ölçütü; V8 **18 kabul / 6 hata** (4 V9'a özgü görevde V8 karşılığı yok + 2 kasıtlı hata), V9 **22 kabul / 2 hata** (yalnız 2 kasıtlı hata); `v8-cold/warm`, `v9-cold/warm`; model turu 0, sağlayıcı çağrısı 0; araç çağrısı 26→42, yerel okuma birimi 1910→3440, yazılan çıktı 0→5442 bayt; V9 cache hit cold 0 → warm 1; sıra değişimi kabul/normalleşmiş sonuç aynı; her özellik tek tek kapatma **12/12**; `comparePairs state=unknown`; tahmini maliyet kolonu yerel projeksiyon (T07 fiyat bilinmediği için toplam `null/UNKNOWN`, bilinen kısım 583 mikro birim), gerçek fatura/nakit/Go kotası/abonelik/token **UNKNOWN/null**; aktivasyon yok. Ayrıntı: `BENCHMARK.json`, `AGENT_REPORT.md`.
- **Özellikler:** `FEATURES.json` W01–W12 (V8 karşılığı, yeni çağıran, tetiklenme, kanıt, durum, kalan engel; otomatik/elle/fixture yolları ayrı). Tüm 01_ROUTER maddeleri yerel/izole kapsamda **PASS**; açık koşullar yalnız gerçek fatura/pilot/fiziksel iki PC/canlı servis/bağımsız QA (`NOT_RUN`/`UNKNOWN`).
- **Kaynak kimliği:** V8 **479/43** → V9 **493/46**; **+17 eklenen, 3 izlenen değiştirilen, 0 silinen**, ek `THIRD_PARTY_NOTICES` güncellemesi; 0 manifest uyuşmazlığı; V7/V8 teslim dosyaları değişmemiş. `SOURCE_IDENTITY.json`, `evidence/source_manifest_*.json`, `evidence/change_diff.json`, `evidence/end_identity.json`.
- **Doküman/kanıt:** `AGENT_REPORT.md`, `FEATURES.json`, `TEST_RESULTS.json`, `BENCHMARK.json`, `PATCH.diff`, `ROLLBACK.md`, `RERUN.md`, `DONOR_MAP.md`, `integration/v9-rollback.example.json`, `licenses/`, `qa/`, `evidence/`.
