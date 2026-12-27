# NSE — GitHub dışı yerel işlemler ve referans verisi

Bu çalışma resmi proje sayfalarını, resmi kaynak deposu arayüzlerini ve standartları hedefli olarak tarar. Her satırın doğrudan gözlenen kanıtı, önerilen kullanım alanı ve kabul kapısı [CSV envanterinde](NON_GITHUB_SOURCE_INVENTORY.csv) yer alır. Platform, birincil kanıtın bulunduğu yeri gösterir. Bağımsız yayın sayfası doğrulanmış bir projenin ayrıca GitHub aynası olabilir.

## Öncelikli mekanizmalar

| İş | Aday ve çalışma şekli | NSE kabulü |
|---|---|---|
| Bir kod değişikliğinin etkilediği yolları hesapla | Soufflé ile revizyona bağlı sembol, import, çalışma zamanı ve test faktları üzerinde değişim başlangıçlı erişilebilirlik. | Sonuç yolu ve kayıp kenar görünür. Dil/alan ayrımı, aşırı geniş veya eksik kanıtta güvenli fallback. |
| Ağaç ve zincir verisinde tekrar eden sorguyu azalt | SWI-Prolog tabling aynı mantıksal alt sorgunun yanıtını yeniden kullanır. | Doğru invalidation ve graph sürümü, sonlu girdi, süre sınırı ve bellek profili. |
| JSON API yanıtını prompt öncesi küçült | JSONata ile iş tanımına ait izinli alan seçimi ve grup/özet dönüşümü. | Tam verinin lokal kaynağı ve çıkarılan alanların şeması kaydedilir. Ücretli modele yalnız gerekli sonuç veya hata kodu gider. |
| İlişkili metadata için açık sorgu ve doğrulama | SPARQL ile seçilmiş altgraf, SHACL ile shape hata raporu, isteğe bağlı JSON-LD aktarımı. | Ağ access, SERVICE ve remote context varsayılan kapalı, shape ve kaynağın revizyonu sabit. |
| XML ve CSV biçimi, harici veri lookup | XPath 3.1 ile hedefli okuma, XSD 1.1 ile hata raporu, CSVW eşleme standardıyla formata bağlı JSON. | Kaynak byte veya row locator ve schema sürümü. XML dış varlık, uzaktaki import ve kaynak sınırları fixture'da kontrol edilir. |
| Dosya biçimini ve Linux yapılandırmasını çöz | Shared MIME Info, IANA Media Types, XDG Base Directory ve Desktop Entry kuralları. | İmza ve içerik doğrulaması, platform ayrımı ve değiştirme/çalıştırma yetkisi. MIME tahmini bir güvenlik kararı vermez. |
| Belgede yalnız ilgili parçayı al | RFC Editor, man-pages, Python stdlib ve GTK belgelerinde exact sürüm/simge/section metadata araması. | Kullanılan kaynak ve revizyon gösterilir. Örnek kodu izin ve çalışma testi geçmeden uygulama. |
| Sayısal/uzamsal işi doğrulanabilir araca taşı | Eigen, GEOS, PostGIS ve PROJ ayrık adaptörleriyle matris, koordinat ve geometri işlemleri. | Dönüşüm kaynağı, datum, birim, tolerans ve sonuç örnekleri. Domain kararı uygun uzmanlık ve veri gerektirir. |

Aday sıra bir performans sıralaması değildir. İlk testler, en dar sözleşmeyle doğrulanabilir yerel işlemlerden seçildi.

## Platform erişimi

- **GitLab.com ve freedesktop GitLab.** Graphviz, Eigen, Inkscape ve desktop-file-utils proje arayüzleri erişilebilir. Inkscape’in kaynak dosya sayfasının kimliği görüldü, dosya içeriği okunamadı. Graphviz/Eigen için ayrı resmi kullanım dokümanı okundu. Commit sabitleme ve fonksiyon gövdesi incelemesi bu pakette yapılmadı.
- **Codeberg.** Zig’in resmi taşıma bildirimi canonical origin’i Codeberg olarak veriyor. Forgejo’nun resmi derleme talimatı Codeberg checkout’ına yönlendiriyor. Depoları doğrudan açma denemeleri başarısız. Durumlar resmi upstream teyidi ve depo erişimi olarak ayrı kaydedildi. [Zig](https://ziglang.org/news/migrating-from-github-to-codeberg/) · [Forgejo](https://forgejo.org/docs/latest/contributor/from-source/)
- **SourceHut.** SourceHut’un yayımladığı CI örneği scdoc için upstream’i gösteriyor. Doğrudan repo ve builds.sr.ht rehberi taraması engellendi. scdoc satırındaki olası yerel işlev doğrulanacak aday olarak tutuldu. [SourceHut](https://sourcehut.org/blog/2020-07-14-setting-up-ci-for-mailing-lists/)
- **Bağımsız ve standart yayıncıları.** W3C, IANA, OSGeo, freedesktop.org, RFC Editor ve Library of Congress kanıtlarının çoğu resmi belge veya kayıt indeksidir. Başlık veya indeks erişimi ürün davranışı, sürüm lisansı ya da yeniden dağıtım iznini doğrulamaz.
- İlk geçişte Coccinelle Inria, GNU, The National Archives PRONOM/DROID ve POSIX Open Group URL'leri web araçlarıyla açılamadı. URL hatası erişim gözlemidir, proje yokluğu sonucu çıkarılmaz.

## Yerel ölçüm ve veri sınırları

İlk karşılaştırma için aynı iş ve girdi sürümünde iki rota önerilir. Mevcut Tokonom yolu ile yerel aday + fallback yolunun bağımsız görev başarısı, model çağrı sayısı, cache-token kırılımı, dönen yapılandırılmış çıktı boyutu, yerel CPU/RAM ve P95 farkı kaydedilir. Görev başarı sayılarını sabit tutmadan ortalama token karşılaştırması kabul edilmez. Exact sorgu ve açık format dönüştürme adayları operasyon belleği kaydı oluşturabilir. Görev semantiğini çözmek üzere model çağrısı yapılırsa uçtan uca sıfır çağrı sayacı artmaz.

Bu inceleme ücretli model, üçüncü taraf araç kurulumu, örnek arşiv indirme ve geniş corpus alımı içermedi. Hazırlanan envanterdeki platform ve standartlar birbirinden farklı kanıt birimleridir. Birden fazla URL aynı projeye, aynı format ailesine veya halihazırda araştırılan araca ait olabilir. Bu satırlar kaynak adaylarıdır. NSE token veya maliyet faydası için deney yapılmadı.

## Dağıtım indeksleri ve işletim sistemi bilgisi

Debian Code Search, Debian Sources API, Snapshot, Alpine Package Index, FreeBSD Ports, Fedora Packages, Gentoo ve Repology API için birincil arayüzler kaydedildi. Bunlar özellikle çoklu işletim sistemi veya paket sürümü olan görevlerde yardımcı olabilir. Örnek işlem, hedef OS ve mimariyi kayıtlı bir pakete çözmek, paketin sürümü ve dağıtıma özel patch kimliklerini bulmak, ardından yalnız gereken sembolü belge ya da kaynak satırına bağlamaktır. Paket eşlemesi farklı dağıtımlar arasında otomatik eşdeğerlik sağlamaz. Örneğin Alpine musl ve Debian glibc ayrımı bir C/C++ build görevinde bağımsız kabul koşuludur. [Debian Sources API](https://sources.debian.org/doc/api/) · [FreeBSD Ports](https://cgit.freebsd.org/ports/) · [Repology API](https://repology.org/api)

## Kapsam

CSV 61 birincil URL içerir. Bunların 50’si yeni aday etiketiyle işaretlendi. Dört URL önceki dalga için bilinen proje takma adı, altı URL diğer dalgalara göre henüz çözülmemiş olası takma ad, bir URL Zig ile ilişkili ayrı belge kaynağıdır. Yeni aday etiketi daha eski bütün dalgalarda proje yokluğu kanıtı vermez. Konu bazında birleştirilmiş envanterde URL ve proje kimliği ayrımları korunmalıdır.

Aynı tek paket örneği için doğrudan HTTPS JSON incelemesinde Debian Sources API 699 byte yanıtta 9 sürüm kaydı, Debian Snapshot 4.041 byte yanıtta 174 sonuç kaydı döndürdü. İki hizmetin kapsamı farklı. Repology'nin python sorgusu 500.000 byte yanıt sınırını aştı. Bu nedenle kayıt sayısı yazılmadı. [Doğrudan örnek kanıtı](PACKAGE_ENDPOINT_OBSERVATIONS.json)
