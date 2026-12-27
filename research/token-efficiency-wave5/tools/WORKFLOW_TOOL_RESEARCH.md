# Dalga 5: Araç tabanlı yerel dönüşümler ve doğrulama

**Sonuç.** 44 birincil kaynak URL’si incelendi. Bunların 43’ü Dalga 3 ve 4’te tam URL eşleşmesi vermedi. 13 satır bilinen bir proje/ürünün başka dokümanı olabileceği için ayrıca işaretlendi. 26 yöntem belirli görev sınıflarında çağrı kaldırma adayı, 5 yöntem dar veri çıktısı adayı, 13 yöntem kalite kapısı. Bu sınıflandırma, gerçek agent iş yükünde model token tasarrufu ölçümü değildir.

## Uygulanabilir iş tipleri

| Alan | Koşullu yerel yol | Sonraki kapı |
|---|---|---|
| Kod modernizasyonu | Java Refaster kuralları, C++ Clang Transformer, Python LibCST, PHP Rector, Rust cargo fix, Go/Dart tanıları ve C# Roslyn | Derleyici sürümü ve semantik hedef net olmalı. Dry-run diff, değişen dosya kapsamı, idempotence ve test kapısı. |
| SQL değişikliği | SQLGlot AST diff ile dar edit raporu. Skeema veya sqldef ile açık şema taslağı. | Dialect ve DB sürümü pinli olmalı. AST diff eşitlik ispatı değildir. DDL için ayrı izin, rollback ve izole DB gerekiyor. |
| Manifest üretimi | Kustomize/ytt ile belirli overlay, Jsonnet ile pinli parametreler. | Ağ erişimi olmayan render, hedef şema ve manifest revizyonu, beklenmedik kaynak sayısında durdurma. |
| Sözleşmeden tür üretimi | openapi-typescript, Cap’n Proto veya FlatBuffers şemasından çıktılar. | Aynı kaynak sürümü ve doğrulayıcı. Üretilen türler, sunucunun sözleşmeye uyduğunu tek başına kanıtlamaz. |
| Yapısal belge araması | Pandoc AST üzerinden başlık ve kod seçimi; Antora bileşen ve sürüm kimliği; Doxygen ile pinli derleme makroları. | Dosya ve kaynak kimliği, bölüm kapsamı, isteme ait eksik bilgi bayrağı, CLI bağımlılıklarının izin listesi. |
| Bağımsız sonuç doğrulama | pgTAP/sqllogictest, FileCheck, RuleTester, Protobuf/JSON Schema conformance, KUTTL, kubeconform ve Conftest. | Beklenen olumlu ve olumsuz örnekler, doğrulama hatasını başarı saymama, yetersiz kapsam ölçümü. |

### Örnek NSE kararı

- Girdi “bilinen manifestin tekrarlanabilir test overlay’ini göster” ve yapılandırılmış argümanlar eksiksizse render → şema → local response zinciri kullan. Bu zincir tanımına deploy, shell ve otomatik dış ağ çağrısı eklenmemeli.
- İstek “bu manifest neden production’da başarısız” gibi ortam ve semantik teşhis isterse, yalnız yerel şema geçti diye görev başarılı dönülmemeli. Tahribatsız tanıları kompakt özetle ve yetkili daha geniş yola dön.
- İş “sözleşme alanını yeniden adlandır” ise soyut bir generator seçmek yerine proje sürümündeki schema, typed symbol, fixture, dry-run edit ve kapsam farkı kontrolünün tamamını hazırla. Dinamik çağrı alanları statik analizle yeterli kapsanmıyorsa karar tamamlanamadı olarak işaretlenmeli.
- Kaynak değişiklikleri çalışma ağacına yazılacaksa validation başarılı olsa bile ayrı mutation yetkisi gerekir. W4 prototipi için mevcut read-only sınır devam eder.

## Yerel deney

Sadece bu araştırma için üretilen üç sentetik girdi üzerinden jq, Pandoc ve Graphviz çalıştırıldı. Bağımsız beklenen değerlerle **6 kontrol** geçti:

| İş | Ölçülen çıktı | Kontrol |
|---|---|---|
| jq belge alanı seçimi | 609 B fixture → 33 B seçili çıktı | Sürüm alanı doğru; çoğul kimlik ve yanlış hücre tipi başarısız. |
| Pandoc başlık içi kod seçimi | 1.265 B Markdown; 6.195 B tam ara AST → 14 B seçili JSON | İstenen kod bloğu korunuyor; sonraki bölümün kodu dışarıda. |
| Graphviz kenar seçimi | 82 B DOT; 746 B layout → 80 B kenar listesi | Dört kenar exact oracle ile eşleşiyor. |

Bu byte’lar format dönüşümü ve görev kapsamı etkisini gösterir. Örneğin Graphviz ara çıktısı girdiden büyük olduğu için “daha kısa araç çıktısı” çıkarımı karşılaştırılan temsile bağlıdır. Model deneyi yok. CLI sonuçları gerçek bir modeldeki token veya maliyet farklılığını ölçmez. İşletim sistemi düzeyinde ağ denetimi yapılmadı ve yalnız yerel, link içermeyen sentetik girdiler kullanıldı.

Yerelde çalıştırma: python research/token-efficiency-wave5/tools/check_typed_tool_fixtures.py

## Kanıt dosyaları

[Birincil kaynak envanteri](WORKFLOW_TOOL_METHODS.tsv) · [Deney kodu](check_typed_tool_fixtures.py) · [Deney çıktısı](TYPED_TOOL_FIXTURES.json)

Kapsam kısıtı: format ve şema işlemleri doğrulanmış kapsamda model turunu kaldırabilir. Üretim davranışı, erişim kapsamlı hata teşhisi ve semantik kod düzeltmesi için bağımsız oracle ve host politikası gerekir.
