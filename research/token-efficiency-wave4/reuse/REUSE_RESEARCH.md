# Sürüm bilgili çözüm yeniden kullanımı

**Sonuç.** 40 birincil URL tarandı. 39 URL, Wave 3 ana envanteri ve yerel ek envanterleri içinde tam eşleşme vermedi. SCALM karşılaştırma kaynağı olarak işaretlendi. URL farkı yeni proje kanıtı sağlamaz. Aynı ürünün belge, makale veya repo URL'si farklı olabilir. Kaynak ve yöntem envanteri [REUSE_SOURCES.tsv](REUSE_SOURCES.tsv) dosyasında.

## Aday bulma ve kabul

1. **Klon veya eski yama eşleşmesi aday üretir.** SourcererCC, NiCad, DECKARD ve JPlag sözcük veya yapı düzeyinde benzerliği farklı yollarla yakalar. Git patch ID, aynı düzenleme için bir aday anahtarı verebilir. Getafix ve FixMiner, önceki düzeltmeleri AST düzenleme şablonlarına dönüştürür. Önceki bir düzeltmenin test sonucu, farklı repository snapshot'ındaki adayın sonucu olarak kullanılamaz.
2. **Uygunluk ayrı doğrulanır.** Kayıt asgari olarak repository kimliği, değişmez revizyon, kapsanan dosya/satır kimliği, başlangıç artifact'i, ilişkili şema, policy, lisans durumu ve bağımsız test sonucu taşır. Otomatik yazmada tutulacak karar modelden gelmez. Sınırlar belirsizse salt okunur öneri verilir ya da işlem durur.
3. **Otomatik yeniden yazmada test sonucu ve işlem bağlamı saklanır.** Yapılandırılmış değişiklik, uygulama öncesi alan/kapsam kontrolüne ve uygulama sonrasında diff ile bağımsız test kontrolüne tabi. Veritabanı tablosu güncellemelerinde SQLite Session, uyumlu başlangıç verisi ve aynı şema şartıyla değişim kayıtlarını taşır. Bu mekanizma crash recovery journal'ı veya schema migration sağlayıcısı olarak kullanılmaz.
4. **Önbelleği sonuca göre değerlendir.** Anlamsal cache, doküman ve tanılama adaylarını sıralayabilir. Ödeme, izin veya üretim kodu değişikliği gibi etkili işlemlerde aynı bağlam, aynı yetki ve taze veri doğrulanmadan önceki cevabı çalıştırma. TTL, geri çekilmiş lisans veya politika kaydı yoksa beklemeksizin invalidation gerekir.
5. **Corpus kayıtlarını taşınabilir kıl.** Croissant kayıt kümelerini ve dağıtımları, RO-Crate araştırma varlıklarını ve ilişkilerini, OpenLineage iş/koşu/veri bağlantısını tanımlar. İlk uygulama sade bir yerel JSON veya SQLite tabloyla ölçülebilir. OCI/ORAS dağıtım ve çok istemci taşıma ihtiyacı olduğunda değerlendirilebilir. Binary format ve delta araçları için kazanç paydası yerel bayt, CPU, I/O ve gecikmedir. Harici model tokenı ancak daha küçük bilgiyi gerçekten model isteğine verdiğimizde değişir.

## Ölçülen dar fixture

Sentetik Git deneyi, boşlukları farklı iki yamanın **aynı normalleştirilmiş patch ID** üretmesini doğruladı. Doğru temel metinde check geçti. Aynı ID'li diğer patch o metinde check aşamasında reddedildi. Deney dosyayı değiştirmedi. Git sürümü ve 4 kontrol [LOCAL_PATCH_SCOPE_OBSERVATIONS.json](LOCAL_PATCH_SCOPE_OBSERVATIONS.json) içinde. Bu sonuç git apply kontrolünün çalışma zamanı doğruluğunu kanıtlamaz. Benzerlik anahtarı ile geçerlilik arasındaki ayrım için tekrar edilebilir bir örnek sağlar. [Fixture komutu](check_patch_scope.py).

## Zamansal kontrol ve A/B

LessLeak-Bench, 83 yazılım mühendisliği benchmark'ında veri sızıntısı araştıran çalışmadır. Time-Consistent SE Benchmark, T0 anındaki repo ve T0 öncesi bilgiyle, (T0, T1] aralığında oluşan görevler üzerinde eşleştirilmiş karşılaştırma önerir. [LessLeak-Bench](https://arxiv.org/abs/2502.06215) · [Time-Consistent Benchmark](https://arxiv.org/abs/2603.26137)

- **A** aynı repo, model, bütçe, bağlam ve oracle ile temeldir. **B** aynı koşullara sadece sürümlü aday seçimi ekler. **C** B üzerine exact önkoşul ile yerel doğrulama ekler. Arama ve doğrulama farkları böylece ayrıştırılabilir.
- Eğitim, katalog, ayar ve test öncesi izin verilen zamanı dondur. Repo ailesi, fork, patch kimliği ve yakın AST/klon kümülatif olarak gruplanır. Aynı grup eğitim, ayar ve holdout bölümlerine dağıtılmaz. Aynı holdout görevi A, B ve C kollarının tümünde kullanılır. Temiz test oracle'ı çözüm corpus'una verilmez.
- Bilerek olumsuz testler ekle. İzin değişmiş ama patch'e benzer görev, upstream API'den tip değişikliği, geri çekilmiş lisans, eski veritabanı şeması, aynı hata metni üreten farklı neden, eksik güvenlik testi ve post-T0 gelecekteki commit.
- Raporla: doğrulanmış görev başına harici giriş/çıkış/muhakeme tokenı, API sayısı/maliyet, false hit ve yetkisiz replay, kabul gecikmesi, cold/warm farkı, data footprint, indeks yeniden oluşturma zamanı. Araç ve model çağrıları ayrı kolon. Veri, model ve görev revizyonunu kaydet.

**Kabul önerisi.** Pilot önce tam eşleşme ve salt okunur öneri. Aday katmanı iyileşse bile yanlış sürüm veya yetki eşleşmesinde gate açılmamalı. Önceki yayımlanmış sonuçlar yerel NSE tasarrufunu ölçmez. Bu kapsamda üçüncü taraf kodu/corpusu çalıştırılmadı ve ücretli model deneyi yapılmadı.
