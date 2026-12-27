# Araştırma devri

Bu checkpoint, başlangıçtaki 120 başlıklı ana direktifin token ekonomisi odaklı genişlemesidir. 40 sorgu ilk sayfaya kadar yürütüldü. 15 sorguda sonraki sayfa var. Önceki genişleme ve Tokonom ana teslimleri değişiklik kapsamının dışında.

## Kabul sonuçları

| İş | Durum | Kanıt ve sınır |
|---|---|---|
| Envanter, kanıt seviyeleri ve URL tekilleştirme | PASS | Ana ve ek CSV/JSON tablosu. Tam URL yakınlığı ve GitHub depo adı normalizasyonu. Platform alias ve eşdeğer fork çözümleri kısmi. |
| Aday keşfinin doygunluğu | INCONCLUSIVE | İlk/son sorgu kümeleri farklı, arama tek sayfa ve relevance filtresi gerektiriyor. |
| Yerel fixture ve test bağımlılığı seçimi | PASS | Toplam 11 fixture kontrolü, indeks 45/45 oracle eşleşmesi. |
| Pinned statik kod bölgeleri | PARTIAL | Fonksiyon ve dosya sınırları var. Kaynak testlerinin ve bağımlılıkların L3 incelemesi açık. |
| Corpus lisansı, gizliliği ve örtüşme | PARTIAL | Metadata, erişim ve örnek statü var. Kaynak içeriği alınmadı veya sayılmadı. |
| Uçtan uca NSE token ve kalite ölçümü | NOT_RUN | Ayrı çalışma ve karşılaştırma arm’ları gerekli. |
| Production entegrasyonu | NOT_RUN | Araştırma kapsamı. |

## Deney sırası ve kabul koşulları

1. Birbirinden ayrılmış 30–50 sentetik veya açık lisanslı görevle tekrarlanabilir baseline kur. İş türü, değerlendirme oracle’ı ve kalite marjını önce sabitle.
2. AST/LSP ve yapılandırılmış veri adaptörünün exact arama yolunu, bir proje şablonunu ve bir deterministik dönüşümü yalnız dry-run arm’ına ekle. Görev karışımında son kullanıcı niyeti ve kapsam dışı fallback’i ayrı kaydet.
3. Kaynağa erişim yetkisi ve sağlama digestine uyumlu tam provenance logunu test et. Aynı revizyon, araç, girdi ve oracle bozulduğunda cache miss’i doğrula.
4. 50–100 lisansı ve test izi açık geçmiş çözüm adayında harici bağımlılık ve en az iki upstream ailesi incele. Holdout ile source overlap hem repo ailesi, hem issue, hem patch kimliği üzerinden kontrol edilmeli. Gerçek ham archive download’ından önce bu örnek küçük tutulmalı.
5. Asgari bağımsız koşulları geçen arm’larda soğuk/sıcak cache, local CPU/GPU ve retry etkilerini karşılaştır. Tokonom ledger’ın ham sayaçlarını sağlayıcıların raporladığı tanımla doğrula.
6. P0 kaynakların kalan L3 dosya ve bağımlılık incelemesini tamamla. GitHub sonraki sayfaları, alternatif platform metadata eksiklerini ve blocked URL alternatiflerini erişim sınırlarıyla ele al.

Özel proje artefaktı, credential, ham hassas log, test oracle’ı veya lisansı belirsiz üçüncü taraf içeriğini araştırma dalına ekleme. Kamuya açık araştırma çıktıları dokümantasyon, kaynak bağlantısı, statik mekanizma özeti ve sentetik fixture içerir.
