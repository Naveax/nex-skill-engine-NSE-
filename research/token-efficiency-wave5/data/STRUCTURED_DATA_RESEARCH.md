# NSE Dalga 5 — Yapılandırılmış referanslar ve kabul korpusları

40 birincil kaynak URL’si incelendi. Dalga 3 ve 4’ün birleşik 801 URL anahtarıyla tam eşleşme yok. Aynı teknoloji bir önceki dalgada farklı bir belge veya proje adıyla geçmiş olabilir. Envanter, kaynak türü ve önerilen kullanım sınırlarını satır bazında kaydeder. [Kaynak envanteri](STRUCTURED_DATA_SOURCES.tsv)

## 1. Paket bilgisi için model istemi yerine yapılandırılmış sorgu

**P0 prototip adayı.** Paket koordinatı ve istenen bilgi açık olduğunda bir ekosistem adaptörü üzerinden küçük metadata cevabı al. Kayda kaynak, istek/yanıt biçimi, kesin sürüm, platform, yayın/yank durumu, zaman ve checksum ekle. SDK veya repository dosyası çekmeden önce bu kayıt yeterliyse çağrı kapatılabilir. Kurulum ve kod yürütme bu aşamadan ayrı kararlardır.

| Örnek | Sınırları içinde doğrudan gözlem |
|---|---|
| PyPI Simple JSON, packaging | 59.693 byte. 110 artifact metadata satırının 110’unda SHA-256, 2 yank işareti ve 55 sürüm etiketi vardı. Artifact ve version satırı farklı birimlerdir. |
| Cargo sparse, itoa | 9.919 byte. 38 sürüm, 20 açık rust_version alanı. Eksik alan uyumluluk garantisi vermez. |
| Go module proxy, golang.org/x/text | 407 byte. 53 benzersiz yayın etiketi. Pseudo-version’lar bu listede sayılmadı. |
| npm Registry, semver/latest | 2.736 byte. Gözlenen dist-tag 7.8.6, license alanı ISC, Node engines kısıtı vardı. Latest değişkendir. |
| NuGet registration, Newtonsoft.Json | 10.328 byte gzip cevabı açılırken 300.000 byte sınırını geçti. Açılmış tam boyut ölçülmedi, katalogun devamı işlenmedi. |
| NuGet sürüm yaprağı, Newtonsoft.Json 13.0.3 | 343 byte aktarım, 747 byte açılmış metadata. Yayımlanma işareti, katalog ve içerik referansı görüldü, referanslar izlenmedi. |
| Packagist P2, psr/log | 6.918 byte. 12 sürüm satırı ve composer/2.0 minified biçim işareti. Alanların sürümler arasında delta kodlanması ayrı açma/validasyon ister. |

[Makine kaydı ve proses sınırı](PACKAGE_METADATA_OBSERVATIONS.json) · [Metadata deney kodu](observe_package_metadata.py). Yedi HTTP isteğinin altısı metadata olarak parse edildi, NuGet paket indeksi açma kotasında durdu. Örnekler sabit paket adlarına bağlıdır. Registry kapsamı, toplam paket sayısı, gecikme, güvenilirlik, harici model tokenı veya gerçek agent başarısı ölçülmedi. Kaynak yükleri çalışma ağacına kaydedilmedi. Örneklerin hiçbiri paket içeriği indirmedi veya çalıştırmadı. Sürüm yaprağı ile bütün indeks aynı bilgiyi sunmaz; yalnız exact lookup ihtiyaçları için küçük cevabın tercih edilmesi destekleniyor.

### Tekil bağımlılık çözümü için kabul

1. İstek bir ekosistem, ad/namespace ve seçiciden oluşmalı. Bilinmeyen ekosistem, belirsiz paket veya başlangıç hedefi açıklama gerektirir.
2. Cache anahtarı registry origin, koordinat ve exact sürüm, istenen metadata alanları, erişim kapsamı ve platformu içermeli. Yank veya revizyon değişirse stale kayıt yenilenmeli.
3. Sürüm filtresi dilin kurallarına uymalı. Cargo feature ve target, Go path ve pseudo-version, NuGet target framework, Python environment marker/ABI ve Composer platform koşulları farklıdır.
4. Yayıncı lisans alanı ve curator notu, dosya düzeyi lisans kabulü ve kurulum izni ayrı tutulmalı. Bilinmeyen, eksik veya çelişen haklarda içerik yürütülebilir katmana geçmemeli.
5. Eksik kaydı "uyumlu", "güvenli" veya "bulunamadı" ile eşitleme. Kaynağa erişim, otorite, freshness ve package identity bilinmeli.

## 2. Kod ve araç girdi doğrulaması için bağımsız oracle

**P0.** JSON Schema Test Suite/Bowtie, TOML, YAML, JSONPath ve CSV Spectrum gibi korpuslar her dil/biçim için aynı beklenen sonucu tekrar tekrar insan veya modele yazdırmadan fixture sağlar. Conformance sonucu yalnız seçilen standart, sürüm ve fixture içerik ailesi için geçerlidir.

- JSON/JSONPath ve JSON Patch ilgili biçime ait testleri ayrı grupta çalıştır. Bir JSON Patch doğrulama sonucunun doğruluğu hedef repo, preimage, uygulama yetkisi ve çalışmanın son testi hakkında yeterli değildir.
- Unicode normalization vektörleri Türkçe ve birleşik işaretli metinlerde fixture olarak kullanılabilir. Metin görünümü eşdeğerliği dosya yolu, gereksinim kimliği veya byte digest eşdeğerliği anlamına gelmez.
- ECMAScript Test262, Web Platform Tests, CWL ve W3C SPARQL kaynaklarından yalnız izinli test dilimi ve statik fixture import edilmeli. Araştırma bu kaynakları çalıştırmadı. Kötü niyetli içerik, ağ kullanan testler ve kaynak tüketimi örnekleri otomatik yürütülmemeli.
- Tree-sitter parser testlerinin input ve expected syntax tree yaklaşımı doğrulandı. Python test alt dizininin doğrudan ilk okuması engellendi. Bu kaynak için fixture sayısı veya uygulama kanıtı yazılmadı.

## 3. Model bağlamı yerine sürümlü API ve kütüphane sözleşmesi

**P1.** OpenAPI Overlay, OData CSDL, Microsoft Graph metadata, .NET API Catalog, Python typeshed, TypeScript DOM bildirimleri ve Terraform provider schema ile bir alanın tipi, API kullanılabilirliği veya bilinen kural değişikliği yerel yapılandırılmış erişime çevrilebilir. Kubernetes Discovery bilgisi, müşteri kümesinde yazma yetkisi sağlamaz. Terraform CLI şemasına erişim, onaysız sağlayıcı başlatmayı haklı kılmaz.

Önerilen yerel kayıt: kaynak URI, immutable kaynak kimliği veya blob digest, exact sürüm/dialect, compat platform, lisans durumu, revizyon dizisi, çözüm alanı, bağımsız doğrulama durumu. Source descriptor ile üretilecek tool action farklı kayıtlardır. Dış metadata veya fixture içindeki metin yetki veremez ve modele talimat olarak eklenemez.

## 4. NSE deney tasarımı

| Kol | Sabit koşul | Ölçü |
|---|---|---|
| Paket/API sorusu için standart coding agent ve yerel metadata noktası | Aynı görev, sabit tarih ve target, sürüm eşleştirme oracle’ı | Başarılı görev başına harici input/output, cache ve çağrı; resolver yanlış eşleşme; stale oranı |
| Modelden schema fixture üretimi ve birincil test korpusu | Aynı parser ve dialect, held-out invalid/ambiguous testler | False accept, false reject, oracle ile sonuç eşleşmesi ve test hazırlık çağrısı |
| Tüm API açıklaması ve tekil operation/schema projection | Aynı soru, bağımsız derleme/şema kontrolü | Token dışındaki byte, soğuk/sıcak cache, exact doğruluk, eksik bağımlı tip |
| Registry geniş liste ve exact sürüm yaprağı | Aynı iş sorusu, bağımsız sürüm kimliği ve lisans gözlemi | Gönderilen byte, parse sınırı, iş başına dış registry sayısı, harici model tokenı ayrı alanlar |

Bu dalga adaptör entegrasyonu, üçüncü taraf test yürütmesi veya ücretli model deneyi yapmadı. Paket metadata ölçüleri yalnız yerel veri alma yollarının sınırlarını gösterir.
