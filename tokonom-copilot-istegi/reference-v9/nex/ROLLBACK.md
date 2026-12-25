# TV9-N-1225 — ROLLBACK (NEX MultiChat V9)

## Kod geri alma
- **Tam V9 geri alma:** `git -C "C:\Users\umut\Documents\Varsayılan Proje\nex-work" revert --no-edit a34f65c` → V8 teslimi `382eb6b` (V7 `eca09a3`, V6C `251fc5b`, V6 `92a034b`, V5 `42e8d8b` korunur). Beklenen test: `npm test` **300/300** (V9'un 98 testi kalkar; V8/V7/V6C/V5 300 testi kalır).
- **Yalnız davranışsal kapatma:** `NEX_AP_V9_MODE=off` (varsayılan). `v9` başlığı/alanı, V9 sayaçları, runner→V9 dinleyicisi, `/v1/v9/*` mutasyonları devre dışı; V8/V7/V6C/V5 çıktı ve yan etkileri birebir korunur. `active` yalnız `NEX_AP_V6_MODE=isolated` izole testte kabul edilir.
- **Tek özellik kapatma:** `NEX_AP_V9_DISABLED_FEATURES=contract,templates,report,budget,completion,cost,retry,fix,analysis` (virgülle; bilinmeyen adlar yok sayılır). `contract` kapalıyken V9 başlığı/alanı eklenmez; her özellik kendi V9 çağrısında `v9_feature_disabled` döner, V8 çalışmaya devam eder.
- **Güvenli degrade / W12:** `POST /v1/v9/rollback-guard {action:"degrade",reason:"..."}` veya `comparePairs` rollback (kalite/güvenlik/maliyet) V9'u degrade eder: `preDispatchChat` V9 başlığı eklemeden V8/V7/V6C baseline'a döner, `transportField` payload'ı değiştirmez, V9 mutasyonları `v9_degraded_disabled` döner; önceki yan etki (fix/session/analysis) tekrarlanmaz. Açık onarım yalnız test/operatör: `POST /v1/v9/rollback-guard {action:"reset",reset:true}`.
- **Şablon/önbellek geri alma:** `NEX_AP_V9_MODE=off` veya `contract` disable; elle düzenlenen şablon dosyaları korunur; `v9-templates/*.docs.md` / `*.client.mjs` üretimi `off`'ta durur. Bozuk şablon kataloğu/üretim `unknown_template_id`/`unsafe_template_definition` ile fail-closed.
- **Fix/analiz geri alma:** İzole fix `tests_failed_reverted` ile yalnız kendi yamasını geri alır; `V9AnalysisHub` sonuç önbelleği TTL ile düşer, bozuk cache dosyası boş yerel önbellekle fail-closed davranır; kaynak kod/analiz metni taşınmaz.
- **Dosya değişiklikleri:** `a34f65c` (21 dosya: 16 yeni, 5 değişen). Runtime dosyaları: `v9-templates/<template>.client.mjs`, `.docs.md`; `v9-isolated/*` (yalnız active fix); `v9-analysis-cache.json` (TTL'li digest/kanıt ref). V8/V7 veri dosyaları biçimi değişmedi; `v7-workflow-state.json` analysis producer fence/lease için ortak kullanılır (V7 biçimi değişmedi).
- **Taşıma alanı:** V9 `shadow|active` iken V6C `/v1/v6/hook/evaluate` yanıtına opsiyonel `v9` alanı eklenir; `v8`/`v7` alanları değiştirilmez. `off`'ta `v9` yoktur; V8 Z01–Z12 ve V7 Y01–Y10 kanıtı korunur.

## Dış alanlar / doğrulama
- Canlı config/restart/deploy yok; yalnız geçici test dizinleri kullanıldı/temizlendi. V9 paketi (`SHA256SUMS` 6/6), V8 paketi (6/6), V7 paketi (50/50), `model-router/**`, `nexowire/**`, `exchange-v9/router/**` NEX tarafından değiştirilmedi.
- `exchange-v9/nex/**` git dışıdır; `git revert` bu kanıt dosyalarını silmez. Router kendi alanını kendi geri alma/kanıtıyla yönetir.
- Doğrulama: `git -C ...\nex-work revert --no-edit a34f65c` → `cd nex-work\autopilot\sidecar && npm run check && npm test` → V8/V7/V6C **300/300**; `node exchange-v9/nex/run_v8_preserved_check.mjs` → Z01–Z12 12/12.
