# NSE için yerel çözüm ve veri katmanları

## Uygulama sırası

**P0. Sözleşmeli yerel işlemler ve dar kod okuma.** Bir işin girdisi, etkisi ve beklenen çıktısı ayrıştırılabiliyorsa önce doğrulanabilir bir araç çalıştır. Örnekler OpenAPI ve Protobuf istemci üretimi, SQL tip üretimi, şema doğrulama, JSON/CSV dönüşümü, sembole göre okuma, mekanik refactor ve bağımlılık listesi çıkarma. Sözleşme dışına çıkan işlem açık bir gerekçeyle mevcut agent yoluna dönmeli. Her denemede değişiklik planı ve araç etkisi doğrulanmalı.

**P1. Versiyona bağlı yapılandırılmış bilgi.** Paket kilit dosyası, manifest, tür bildirimi, kurumsal şema ve yerel belge indeksi önce doğrulanmalı. Web uyumluluk verisi, API açıklaması, OSV/SBOM eşleşmesi, SPDX kimliği, CLDR ve IANA gibi tablolar yetenek kapsamı içinde yerel bir sorguyla cevaplanabilir. Canlı bir endpoint veya güncel kota için güncel yanıt gerekir. Süresi geçmiş yerel veri model tahminiyle doldurulmaz.

**P1. Doğrulanmış çözüm hafızası.** Aynı proje ve sınırlar altında başarı gösteren bir çözümü parametrik olarak yeniden uygula. Dış PR ve agent trajectory’leri ilk etapta hipotez üretir. Kayıt bazında kaynak kökeni, lisans, gizlilik, test ve güvenlik kapıları geçilmeden yürütme adayına dönüştürülmez.

**P2. Bağlam sıkıştırması ve model çağrısı ekonomisi.** Optimizasyon kararını gerçek token/maliyet telemetrisiyle ver. Şemaları ihtiyaç anında getir, büyük araç verisini yerel sakla, gerekiyorsa kaynak aralıklı görünüm ver. Kayıplı özetleme ve semantik cevap tekrarını görev başarısına ve yanlış yeniden kullanım oranına göre ayrı deney olarak tut.

## İş türü bazında araştırma matrisi

| İş | İlk aday | Yerel çıktı ve kabul kanıtı | Token etkisi hipotezi |
|---|---|---|---|
| OpenAPI istemci, DTO ve stub | OpenAPI Generator, Kiota | Kaynak spec + generator/template kilidi, çıktı derleme, auth/timeout/sürüm testleri | Kod üretimi ve hata giderme çağrısı |
| SQL sorgu ve tipleri | sqlc, jOOQ | Şema ve sorgu girdisi, null/transaction/DB sürüm testleri | Kod üretimi, tekrar |
| Protobuf/olay sözleşmeleri | Buf, protoc, AsyncAPI | Breaking kontrolü, golden round-trip, schema negotiation | Okuma, kod üretimi |
| Yeni proje iskeleti | Copier, Cookiecutter, cargo-generate | Sürümü sabit şablon, proje build'i, kullanıcı girdisi validasyonu | İlk model çağrısı ve çıktı |
| Belirli AST dönüşümü | OpenRewrite, LibCST, Roslyn, ast-grep | Eşleşme kapsamı, diff limiti, değişmeyen davranış ve idempotency | Modelden yama isteme ve inceleme |
| Kaynak arama | rg, LSP, SCIP, Tree-sitter, Semble | Sembol, dosya/range, commit ve izin kontrolü, yeterlilik ölçümü | Giriş ve araç turları |
| Büyük çıktı yönetimi | Kaynak aralıklı yerel saklama, RTK veya Context Mode referansı | Tam kanal bulunabilir, hata başı/sonu korunur, provenance ve çıktı bayrakları | Giriş; byte azalması token hesabı yerine geçmez |
| Bağlı bağımlılık çözümü | Kilit dosyası, deps.dev, ecosyste.ms, Graphviz | Doğrudan-geçişli bağ ayrımı ve kaynak kimliği | Model araştırma adımlarını azaltma |
| Belirli doğrulama kuralları | OPA, JSON Schema, CUE | Karar gerekçesi, reddetme fixture’ı, sürüm kontrollü kurallar | Doğrulama çağrısı |
| Test koşma ve cache | Bazel, sccache, ccache, go-task | CAS bütünlüğü, girdiye bağlı cache anahtarı, bağımsız test | Modelin tekrar denemesi azalabilir. Doğrudan etki hesaplama/cache. |
| Prosedür yürütme | Temporal, Dagger, doit | Etki sözleşmesi, tekrar çalıştırma ve geri alma testi, bounded concurrency | Plan/araç turları |
| Girdi-çıktı belirli küçük sentez | cvc5 SyGuS, Z3 | Sınırlı DSL, adım/süre limiti, doğrulanmış son koşul | Belirli görevlerde çağrı ortadan kalkabilir |
| Uyum ve standardizasyon | SchemaStore, MDN BCD, WebRef, DefinitelyTyped | Sürüm eşleşmesi, exact symbol, build ve uyumluluk | Tekrarlı lookup turları |
| Dosya ve sayısal işleme | jq, DuckDB, Polars, Pandoc, FFmpeg | Formata özel parser, boyut ve süre sınırı, yerel çıktı oracle’ı | Modelin veriyi satır satır dönüştürmesi |
| Görsel, CAD, ofis ve coğrafi iş | ImageMagick/libvips, LibreOffice/OpenPyXL, FreeCAD/KiCad, GDAL/PROJ | Girdi profili, format validasyonu, layout veya ölçü oracle’ı | Dosya dönüştürme ve çıkarım işleminden çağrı kaldırma |
| Yerel model yedek yolu | llama.cpp, vLLM, SGLang veya ONNX Runtime | İş türü başına başarı eşiği, donanım yük ölçümü, gizlilik ve model lisansı | Harici model kullanımı, yerel yük artabilir |

## Yayın ölçümlerinin sınırları

| Model ekonomisi bulgusu | Ölçülen eksen | NSE kararı |
|---|---|---|
| SWE-Pruner, %23–54 daha az token raporluyor | Seçili coding-agent görev ve kurulumları | Tam kaynak geri çağırma ve bağımsız test ile benchmark. [Birincil kaynak](https://arxiv.org/abs/2601.16746) |
| AgentDiet, %39,9–59,7 input azalması ve %21,1–35,9 daha düşük toplam hesaplama maliyeti raporluyor | Makalenin görev tekrarları ve kullanılan maliyet tanımı | Uçtan uca başarı ve cache kırılımı ile tekrarla. [Birincil kaynak](https://arxiv.org/abs/2509.23586) |
| TokenEconomizer, %18,4–30,9 daha düşük token maliyeti raporluyor | Makaledeki token maliyeti | Harici model faturası, ham token, kalite ve yerel hesaplama olarak ayrı ölç. [Birincil kaynak](https://arxiv.org/abs/2610.22732) |
| Context Has a Price, prefetch ile %18–34 az okuma/arama, 0,1× cache tarifesinde %33–42 daha yüksek maliyet raporluyor | 20.000 üzeri koşu, makale koşullarında model davranışı ve cache fiyatı | Prefix’i bozabilecek bağlam mutasyonlarına iki cache koşulunda test uygula. [Birincil kaynak](https://arxiv.org/abs/2611.22238) |
| Aynı çalışmada eski gözlemleri silmek cache indirimsiz %19–36 daha ucuz, 0,1× cache tarifesinde %38–116 daha pahalı | Token ve pricing ayrımı | Uygulamayı varsayılan açmak için yayımlanan sonuç yeterli değil. [Birincil kaynak](https://arxiv.org/abs/2611.22238) |

Yüzdeler farklı paydalara ve görev kümelerine dayanır. Birlikte kullanıldıklarında yeni uçtan uca ölçüm gerekir.

## Yerel yönlendirme ve yeniden kullanım

1. İşlem şemasını, çağıranın yetkisini ve dosya kimliğini kontrol et. Yazma ya da ağ yetkisi için işlem kimliğine bağlı açık policy uygula.
2. Repo revizyonu, bağımlılık ve belge sürümü, çalışma ortamı, yetenek sürümü ve hedef dosyaların bugünkü kimliğini çöz. Kimliklerin herhangi biri belirsizse sonucu reuse için geçersiz say.
3. Tam anahtar isabetinde mevcut artifact bütünlüğünü, kullanım yetkisini ve doğrulama raporunun eşleşmesini kontrol et. İşlem aynı koşullarda tekrar koşabilir ve yazma gerekiyorsa plan gösterilip policy kapısından geçirilir.
4. Exact isabet yoksa önce belirli araç ve iş akışı, sonra dar yerel bilgi, ardından gerekirse yerel veya harici model kullan. Benzerlik araması yalnızca aday bulabilir. Yama hâlâ staged ortamda uygulanır ve bağımsız test ister.
5. Testlerden sonra gözlem ve sonucu ayrı sakla. Başarısız adayı negatif cache’e eklerken sebebi, TTL’i ve düzeltmede cache’i geçersiz kılacak girdi sürümünü yaz.

Örnek kayıt alanları: source URL ve sabit revizyon, artifact digest, veri sınıfı, lisans kararı, kategori, giriş şeması, etkilenen yollar, planlanan ağ/yerel yan etki, platform, precondition, bağımsız test sürümü, sonuç ve doğrulama zamanı. Yalnızca gözlem için topladığımız PR, diff, araç sonucu veya başarısız izler proje dışı yetki taşımaz. PII ve secret barındıran içerik doğrudan eğitime veya public rapora aktarılmaz.

## Tokonom ile iş bölümü

- **KEEP.** Budget guard, duplicate-send prevention, negative cache, failure memory, completion gate, feature flags, shadow mode ve güvenli fallback mevcut yerlerini korur. Yeni kaynaklar bu kontrollerin sonucunu geçersiz kılamaz.
- **EXTEND.** Targeted read ve read recipe için AST/LSP yer tanımları, revizyonla bağlı kaynak aralığı ve tam veriye dönebilme sözleşmesi. Cost ledger için uncached/cache-read/cache-write/output/reasoning alt alanları ve cache etkisinin sağlayıcıya göre ayrı hesaplanması.
- **REUSE.** Parametrik şablon, read coalescing ve doğrulanmış çözüm fikrini yerel sözleşme ve kanıtlarla değerlendir. Yetenek kaydı, deterministic dispatcher ve veri adaptörleri agent’tan bağımsız NSE kapsamıdır.
- **BENCHMARK_REQUIRED.** Kaynak trafiğini daraltan kalıplar, yerel embedding rerank, semantic cache, küçük model routing, geçmiş çözüm retrieval, uzun bağlam yönetimi ve cache policy adaptasyonu. Mevcut Tokonom özelliğinin performansını test etmeden değiştirmeye gerek yok.
- **BLOCKED for direct incorporation.** Dosya ve bağımlılık lisansı doğrulanmamış kod, gated dataset, üçüncü taraf dosya veya kişisel içerik. Context Mode’un incelenen sürümünde ELv2 proje lisansı görüldü. Mimari fikir ile kod yeniden kullanımı ayrı karardır.

29 özelliğe ait inceleme [Tokonom karar matrisinde](economy/TOKONOM_ECONOMY_DECISIONS.json). Benimsenebilecek ara yüzlerin ayrıntıları [kaynak kodu bileşen dizininde](PINNED_DONOR_INDEX.json). Öneriyi üretime taşımak için NSE/Tokonom birlikte benchmark gerekir.

## Hacim ve depolama

RAW katmanda sürüme bağlı metadata, kaynak ve lisans kanıtı tutulur. OPTIMIZED katmanda normalleştirilmiş exact digest, değişmez blob, şema ve kısmi arama alanları bulunur. EXECUTABLE katmana yalnızca inceleme ve testleri geçmiş kod ya da deklaratif plan girer. Ham corpus’tan çalışma kütüphanesine küçülme ve token tasarrufu ayrı sonuçlardır.

516 GB → 80 GB, yaklaşık 6,45× daha küçük çalışma kopyası veya %84,5 azalma gerektirir. Bu sayılar verilen hipotezden aritmetik çıkarımdır. Oran ölçmek için ham saklanan byte, normalleştirme sonrası benzersiz byte, içerik sıkıştırma sonrası byte, indeks, snapshot, geçici dosya, model ve çalışma cache’i ayrı kaydedilir. Aşırı kısa indeks adaylarının geri çağırma ve yeniden çözüm maliyeti de ölçülür.

## Karar

P0 kontrollü deneyde aynı başarıyı korursa ilk NSE artışı sözleşmeli yerel araçlar ve revizyona bağlı dar okumadır. Veri şemaları ve küçük doğrulanmış çözüm hafızası ikinci artışa uygun. Büyük corpus’un disk, lisans ve kalite yükü, benzerlik aramasının başarıya katkısı ve örtüşme oranı ölçülünce değerlendirilebilir. Sağlayıcı veya çalışma zamanı değişikliği bu dalganın kapsamındaki bir production kararı değildir. 
