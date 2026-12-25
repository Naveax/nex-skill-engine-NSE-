# V7 üçüncü taraf uyarlama lisansları ve değişiklik notları

Bu proje (`nex-work/autopilot/sidecar`) TV7-N-1225 kapsamında aşağıdaki açık kaynak
kaynaklardan **kavram ve küçük JS portları** içerir. Özgün dosyalar paket `sources/` altında
salt okunur; bu proje ilgili lisans metinlerini `THIRD_PARTY_LICENSES/` altında taşır.

| Kaynak | Lisans | Uyarlanan yer | Değişiklik özeti |
|---|---|---|---|
| AgentSys `lib/state/workflow-state.js`, `lib/patterns/pipeline.js` (Avi Fenesh) | MIT (`LICENSE-AgentSys-MIT.txt`) | `src/v7-workflow.mjs` | `claimTask`, `setPhase`, `canResume` ve aşamalı pipeline ESM'e port edildi; tek sahip + süreli lease/fence, eski sahip geç yazımının reddi, iptal/`uncertain` uzlaştırma ve koordinatör çevrimdışıyken yalnız doğrulanmış yerel sahiplikle devam eklendi. Ham içerik saklanmaz; atomik JSON + kilit kullanılır. |
| Microsoft TokenEconomizer `microskills/observe.py`, `lifecycle.py`, `loopguard/rules.py`, `toolprune/stage.py` | MIT (`LICENSE-TokenEconomizer-MIT.txt`) | `src/v7-routines.mjs` | Rutin yaşam döngüsü NEX durumlarına uyarlandı: CANDIDATE → SHADOW → VERIFIED → APPROVED → SUSPENDED; ücretli hakem yok; ilerleme kanıtı (yeni token/araç sonucu/revizyon) tekrar beklemeyle ayrılır. Araç şeması eleme korumalı araçları (`cancel`, `status_query`, `rollback`, `status`, `reconcile`, `resume`) asla elemez; ihtiyaçta geri yüklenir. |
| Etchplan `redaction.py`, `normalizer.py`, `slotter.py`, `registry.py`, `replay.py` | Apache-2.0 (`LICENSE-etchplan-Apache-2.0.txt`, `NOTICE-etchplan.txt`) | `src/v7-plan-exchange.mjs` | Redaction/secret/PII/URL, slotlama, olay normalizasyonu ve registry ESM'e uyarlandı. Pano/mesaj/DOM içeriği normalizasyon öncesi tamamen dışarıda bırakılır (özgün redaction'ın ötesinde NEX gizlilik değişikliği). Replay canlı çalıştırma yapmaz; kaydedilmiş taban çizgisi ile statik doğrulamayı ayırır, eksik maliyet UNKNOWN/null kalır. Transfer paketi yalnız anonim şema/sürüm/op türleri/opak ref/TTL/sayaç taşır; yerel onay, yerel eşleme, çakışma ve geri alma eklendi. |
| Colby Mchenry CodeGraph `src/mcp/explore-dedup.ts` (starter `codegraph-ranges.mjs`) | MIT (`LICENSE-codegraph-MIT.txt`) | `src/v7-plan-ranges.mjs`, `src/v7-plan-exchange.mjs#planRead` | `mergeRanges`, `intersectRange`, `subtractRange`, `dedupeRange` JS alt kümesi taşındı; `planRead` yalnız aynı proje/oturum/nesil/kapsam/revizyon/dosya/digest ve `retained+recoverable` geçmişte yeniden kullanım yapar. |

## Lisans metinleri
- `THIRD_PARTY_LICENSES/LICENSE-AgentSys-MIT.txt`
- `THIRD_PARTY_LICENSES/LICENSE-TokenEconomizer-MIT.txt`
- `THIRD_PARTY_LICENSES/LICENSE-etchplan-Apache-2.0.txt`
- `THIRD_PARTY_LICENSES/NOTICE-etchplan.txt`
- `THIRD_PARTY_LICENSES/LICENSE-codegraph-MIT.txt`

Apache-2.0 Etchplan uyarlamaları değiştirilmiş çalışma olarak dağıtılır; özgün proje telif/NOTICE
bildirimi korunur. Bu dosya ve lisanslar üretim dağıtım paketine (`nex-work/autopilot/sidecar`)
dahildir. GitNexus kodu kullanılmadı; FlashScript yalnız yöntem (belirlenimci yerel adım +
belirsiz kısmı mevcut bütçeli modele bırakma) olarak ele alındı, kodu alınmadı.
