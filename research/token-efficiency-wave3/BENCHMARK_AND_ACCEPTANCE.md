# NSE token ekonomisi benchmark protokolü

| Baseline veya arm | İzole edilen değişken |
|---|---|
| OpenCode, Codex, Claude Code | Host farkı. Aynı görev, veri snapshot ve bağımsız oracle. Model/API değişiyorsa ayrı blok. |
| OpenCode + Tokonom | Var olan optimizasyon. Aynı host sürümü, model, sağlayıcı, araç politikası. |
| Tokonom + exact repo lookup | Symbol/range ve yapılandırılmış belge erişimi. |
| Önceki arm + deterministik yürütme | Modelden kaldırılan üretim veya dönüşümler. |
| Önceki arm + doğrulanmış çözüm reuse | Aynı görev veya kesin precondition altındaki tekrar. |
| Önceki arm + yerel model | Harici çağrı sıklığı ve toplam hesaplama. |
| Ablasyon | Bağlam sıkıştırması, rerank, prefetch ve cache etkisini önce ayrı, sonra birlikte ölç. |

Dataset oracle patch'ini, test yanıtını veya trajectory’yi çalışma arm’ının veri erişimine dahil etme. Train, tuning ve holdout’u repo ailesi, görev kimliği ve zamana göre ayır. Near-duplicate ve fork akrabalığını gözle ve örnekle. Model ailesini ücretsiz ve ücretli rejimde karşılaştırırken aynı görevi ve sabit bütçeyi kullan. Başarısız deneme ve retry tüketimini başarı başına maliyet hesabına dahil et.

## İş yükleri

- **Nexowire ölçeği.** Birden fazla dilde uzak agent protokolü, sözleşme revizyonu, idempotent mesaj doğrulaması ve Windows/Linux görevleri. Sentetik projede replay, rollback ve uyum oracle’ları.
- **Veosky ölçeği.** TypeScript REST, Postgres göçü, durum geçişi ve e-posta outbox. Sentetik veri, bağımsız entegrasyon testleri, DB sürüm matrisi ve PII içermeyen fixture.
- **Cleaner ölçeği.** Windows dosya sınıflandırma, path kapsamı, bağlantı ve reparse sınırlarını savunma testleri. Geçici bir ağaçta dry-run ve geri alım oracle’ı.
- **Yeni proje.** Rust servis, Python veri akışı, C/C++ kütüphanesi, TypeScript web, C# masaüstü, CLI, Docker ve CI. Şablondan üretilebilen işleri yeni iş mantığı ve belirsiz amaçlı görevlerden ayrı raporla.
- **Mevcut yazılım.** Büyük repo gelişimi, refactor, bugfix, entegrasyon testi, uzun oturum ve çoklu repo. Önceden seçilmiş tıkanma ve hata sınıflarıyla karşılaştır.
- **Veri.** 10K, 100K, 250K, 500K ve 1M satırda exact, BM25, dense ve hybrid retrieval. Cold/warm, incremental build, peak disk, RAM ve geri çağırma maliyetini ayrı raporla.

## KPI ve kabul

Uncached input, cached read, cache write, output ve reasoning sayaçlarını sağlayıcı sözleşmesine göre kaydet. Reasoning output’a dahilse ikinci kez sayma. Bilinmeyen ölçüler null kalır. Fiyat, model, provider ve model sürümünü sabitle veya ayrı deney bloğuna al. Harici model çağrıları, ağ dışı işlemler, yerel model süreleri, peak RSS, CPU/GPU zamanı, disk ve donanım maliyeti ayrı kayıt. P50, P95, P99 ve güven aralıklarını yeterli tekrarda ver. Başarı bağımsız testle belirlenir.

Başarı başına harici token veya USD, tüm denemelerin tüketiminin başarılı görev sayısına bölümüdür. Başarı sıfırsa oran tanımsızdır. Zero-API başarı tüm görevler içinde provider çağrısı olmadan bağımsız kalite eşiğini geçen görev sayısıdır. Aynı workflow için sıcak ve soğuk cache koşulları, farklı cache tarifeleri ve beklenmeyen prefix invalidation ölç. Marjları ve gerekli tekrar sayısını araştırma çalıştırmasından önce belirle. Yetkisiz yan etki, bütçe aşımı veya yanlış yeniden kullanım bir entegrasyon engelidir. Tokonom 0,30 USD günlük ek gider hedefi korunur. Bu plan ücretli deney yetkisi sağlamaz.

## Yerel fixture

[Çalıştırılabilir prob](benchmarks/local_fixture_probe.py) standart Python kütüphanesi ve SQLite kullanır. [Sonuç](benchmarks/LOCAL_FIXTURE_RESULT.json) sentetik görevlerde beklenen değer ve hataları gösterir. Agent düzeyi karşılaştırma, token farkı, latency ve işletim sistemi düzeyinde ağ denetimi bu çalıştırmanın kapsamı dışındadır.
