# Tokonom üstüne eklenecek yöntemlerin marjinal token modeli

**Planlama tahmini, ölçüm değil.** İncelenen Tokonom V9 tabanından sonra ayna görevlerde **%7,2 düşük kapsam / %19,5 karma / %35,6 tekrar yoğun** senaryoları hesaplanıyor. Karma işlerde ilk kabul hedefi **%10–20 daha az toplam harici token** olabilir. Taban zaten bu işlerin çoğunu çözüyor, yeni indeksleme veya sınıflandırma için model çağrısı gerekiyorsa ya da görevler özgün muhakeme ağırlıklıysa ek kazanç **sıfıra yaklaşabilir, hatta toplam token artabilir**. %35,6 bir üst sınır değil, varsayımlı görev karmasıdır. Fatura etkisi ayrı ölçülür.

## Taban doğrulaması

- NSE içindeki Tokonom V9 referans snapshot'ı: `41f662796f8e295d01503eb083c4781390fd233e`. Bu hash orijinal teslim hash'inin ya da canlı Tokonom sürümünün kanıtı değildir.
- NEX cold/warm V8/V9 kollarında her biri 20 eşleştirilmiş yerel görev için başarı ve sahte sağlayıcı dispatch'i 20/20. Gerçek input, output, fatura ve tasarruf alanları `UNKNOWN`; V9 shadow modunda.
- Router benchmark'ında 20 bağımsız eşleştirilmiş görev, 24 senaryoluk katalog ve iki kasıtlı başarısız iş bulunuyor. Her varyantta gerçek sağlayıcı çağrısı sıfır; gerçek token alanı null. Modeled micro-unit, gerçek para ya da token farkı değil.
- Tokonom zaten context selection, targeted read, inflight read coalescing, negative/failure memory, read recipe, V9 yerel karar, çözüm kitaplığı ve biçimsel araç çıktısı işleme yoluna sahip. Bu yeteneklerin mevcut kazancını tekrar saymadım. Yeni adaylar ancak bu yolların **kaçırdığı** görev/bağlam üzerinde değerlendirilir.
- İncelenen `v6-tool-output.mjs` içinde art arda yinelenen logları adetle birleştirme, tanı kayıtlarını konum ve mesajla tekilleştirme, geçen testleri sayıp başarısız/atlanan ayrıntıları koruma, JSON alan projeksiyonu ve head/tail ile gizli satır adedi var. Dosya açıklaması izole/sentetik yolu işaret ediyor; üretimde her çağrı için etkinliğini kanıtlamıyor.
- Wave 5 Türkçe sentetik araç çıktısında 3 tokenizer'da **%24,5–27,6** girintisiz UTF-8 kazancı, yalnız girintili UTF-8 payload'a göre sayıldı. İngilizce karşılık **%33,5–34,3**. Tokonom zaten compact UTF-8 kullanıyorsa bu dönüşümden ilave kazanç **%0**; gerçek API payload'ının yalnız uygun ve henüz dönüştürülmemiş kısmı etkilenir. ASCII kaçışı Türkçe denemesini kötüleştirdi. Yaklaşık %93 küçülme veren alan projeksiyonu ise alan çıkarır; işin ihtiyaç duyduğu her bilgi doğrulanmadan açılmaz.

Kaynaklar: [Tokonom kapsam/kanıt](../../tokonom-integration/TOKONOM_REUSE_PLAN.md), [çakışma analizi](../../tokonom-integration/OVERLAP_AND_REDUNDANCY_REPORT.md), [NEX ölçüm JSON](https://github.com/Naveax/nex-skill-engine-NSE-/blob/41f662796f8e295d01503eb083c4781390fd233e/tokonom-copilot-istegi/reference-v9/nex/BENCHMARK.json), [Router ölçüm JSON](https://github.com/Naveax/nex-skill-engine-NSE-/blob/41f662796f8e295d01503eb083c4781390fd233e/tokonom-copilot-istegi/reference-v9/router/BENCHMARK.json), [araç çıktısı kaynak kodu](https://github.com/Naveax/nex-skill-engine-NSE-/blob/41f662796f8e295d01503eb083c4781390fd233e/tokonom-copilot-istegi/tokonom/nex/sidecar/src/v6-tool-output.mjs), [yerel tokenizer sonuçları](../tokenizer-study/TOKEN_MEASUREMENT_SUMMARY.json).

## Çakışmasız hesap

Taban: aynı işi, aynı doğrulukla üreten **bugünkü Tokonom** tokenları. Harici token toplamı giriş (cache hit dahil) ve çıkıştır; provider ayrı muhakeme tokenı açıklıyorsa ve çıkışın içinde ise ikinci kez sayma. Taban görev isabetleri farklıysa başarı başına toplam tokenı ayrıca karşılaştır.

1. `F`: Yerel deterministik yürütme ve doğrulanmış tekrar kullanımla tam kaldırılan çağrıların taban harici token payı. Görev adedi veya çağrı adedi değildir.
2. Kalan `(1-F)` içindeki tokenı çakışmayan gruplara etiketle. Bir token için atıf sırası: kaldırılmış çağrı → kalan önlenebilir tekrar → kalan yeni JSON serileştirme → kalan yapısal bağlam → kalan dokunulmayan token. Bir tokenı iki gruba yazma.
3. `p_j, p_y, p_t`: Sırasıyla JSON, yapısal bağlam, tekrar gruplarının kalan token payı. `s_j, s_y, s_t`: Kendi grubundaki ilave varsayımlı düşüş. `E`: Yeni harici sınıflandırıcı, doğrulama, düzeltme ve fallback çağrılarının tabana oranı; yerel çalışır ve harici ek çağrı çıkmazsa sıfır.
4. **Düşüş** = `F + (1-F) × (p_j × s_j + p_y × s_y + p_t × s_t) − E`. Etkili oran gerçek defterden doldurulur. Negatif sonuç regresyondur. Ödün verilen kalite ve yetki hiçbir koşulda düşüş sayılmaz.

| Görev karması | Çağrıların kaldırdığı taban tokenı F | JSON payı × düşüş | Yapısal bağlam payı × düşüş | Tekrar payı × düşüş | % E | 100.000 token → |
|---|---:|---:|---:|---:|---:|---:|
| Düşük kapsam / özgün görevler | %3 | %8 × %18 | %14 × %15 | %4 × %20 | 0 | **92.790** (%7,2 düşüş) |
| Karma geliştirme | %10 | %14 × %24 | %23 × %25 | %6 × %25 | 0 | **80.451** (%19,5 düşüş) |
| Tekrar yoğun / sözleşmeli işlemler | %22 | %17 × %28 | %30 × %34 | %7 × %35 | 0 | **64.420** (%35,6 düşüş) |

Yukarıdaki paylar iş örneklerine ilişkin varsayımlardır. Yayımlanmış deneylerin oranları veya farklı tokenizer yüzdeleri toplanmadı. Örneğin karma senaryoda yeni dış trafik `E = %4` olursa net **%15,5** olur. Taban zaten compact UTF-8 ise karma senaryonun JSON kazancı çıkartıldığında **%16,5** kalır. Taban akışı çok başarılı ise F, bağlam ve tekrar payları aynı anda düşebilir.

## Token, cache ve gerçek maliyet

- Yerel indeks/lookup, model girdi boyutu ile çağrı adedini düşürebilir. KV veya provider cache tek başına mantıksal harici tokenı azaltmayabilir; cache-read, cache-write ve tam fiyatlı giriş ayrı sütunlardır.
- **Örnek tarife, gerçek bir sağlayıcı fiyatı değil:** 1 birim tam fiyatlı giriş, 0,1 birim cache-read, 4 birim çıkış, sabit 2.000 çıkış. 10.000 girişin 8.000'i cache hit ise maliyet 10.800 birimdir. Girişi 6.000'e indirirken 4.000 cache hit korunursa 10.400 birim (**%3,7 daha az**); 6.000'i de uncached olursa 14.000 birim (**%29,6 daha fazla**). Her iki durumda toplam mantıksal token 12.000'den 8.000'e, **%33,3** iner. Cache write ve sabit ücret örnekte yoktur.
- Yayımlanmış [Context Has a Price](https://arxiv.org/abs/2611.22238) da önbellek kaybının maliyet tasarrufunu artışa çevirebildiğini gösteriyor. Bu çalışmanın oranları Tokonom oranı değildir.

## Kabul planı

- A: Mevcut Tokonom. B: Aynı sürüm + **yalnız compact UTF-8, deterministik sözleşmeler, doğrulanmış AST/bağlam seçimi ve güvenli tekrar önleme**. Sırasıyla ablate et; birleşik kola giriş/çıkış tokenı ayrı yaz. İlk etapta shadow; kullanıcı veya dosya konumu/izin bağlamı değiştiğinde cache anahtarını geçersiz kıl.
- İlk pilot: 30–50 eşleştirilmiş görev, özgün/karma/tekrar grupları dengeli, cold/warm ayrı. Aynı model ve sağlayıcı ayarları, sıra randomizasyonu, harici gizli testler, aynı bağımsız görev başarı kontrolü. Başarısız/429/fallback/verify dahil tüm harici çağrıları topla.
- Toplam ve başarılı görev başına mantıksal token yanında cache-hit/write, uncached input, output, reasoning altkümesi, çağrı, provider faturası ve p50/p95 süreyi ayrı ölç. Kabul sırası görev doğruluğu, güvenlik, maliyet ve token hedefidir. Önceki iki kalite ekseninde gerileme kabul edilmez. Ücretli çağrı yapılmadı; 0,30 USD ek günlük bütçe harcama izni veya kazanç ölçümü değildir.
