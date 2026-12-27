# NSE Dalga 4, yöntem taraması ve yerel pilot

Bu dalga önceki 664 URL’lik araştırmayı seçici bağlam, modelden bağımsız yürütme, sürümlü çözüm yeniden kullanımı ve tipli arayüzlerle genişletir. Araştırma ile uygulama ayrı kapsamda tutuldu. Prototip deneysel klasördedir.

| Ölçü | Sonuç |
|---|---:|
| Ayrıntılı yöntem/kaynak satırı | 142 |
| Dalga 4 tekil URL anahtarı | 139 |
| Dalga 3 envanterine göre yeni URL anahtarı | 137 |
| Birleşik birincil URL anahtarı | 801 |
| İncelenen ikinci sayfa sorgusu | 15/15 |
| Yeni L0 aday depo URL’si | 1214 |
| Yerel uygun görev tipi | 4 |
| Sentetik test iş yükü | 384/384 beklenen sonuç |

URL anahtarı sayısı proje ya da veri kaydının sayısı yerine geçmez. Keşif sonuçları L0 adaydır. Kod düzeyi kanıt, birincil dokümantasyon, bildirilen akademik sonuç ve çalıştırılan deneyler ayrı alanlarda kaydedildi. Sayfa 2'nin ötesinde kapsam ölçülmedi.

## Bulgular ve kararlar

- **Bağlamı seçerken düzenlenecek kodu koru.** ReFold ve seçici dosya gösterimi, geri yükleme veya kaynak aralığı koruyan yöntemler sunuyor. Araç çıktısı sıkıştırmasının faturaya etkisi sağlayıcı prefix cache’i nedeniyle tersine dönebilir. [Bağlam araştırması](attention/ATTENTION_RESEARCH.md)
- **Girdi ve sonuç sözleşmesini enforce et.** Cedar, rustc JSON, oasdiff, cargo-semver-checks, TAP/SARIF ve provenance yaklaşımları yerel doğrulamaya örnek. Üç kaynak kodu bölgesi sabit commit ve Git blob ile eşleşti. Politika değerlendirme hataları ve geçişsiz baseline invalidation için fail-closed kapısı gerekir. [Yerel yürütme envanteri](execution/EXECUTION_RESEARCH.md)
- **Bulunan çözümü kaynağa ve test sonucuna bağla.** Patch benzerliği tek başına yeniden uygulanabilirliği ölçmez. Dört sentetik Git kontrolünde aynı normalleştirilmiş kimliğe sahip iki varyanttan yalnız geçerli temel metne uyan ön kontrolden geçti. [Yeniden kullanım ve leakage](reuse/REUSE_RESEARCH.md)
- **NSE’de küçük, kapalı bir uygulama yüzeyi kullan.** İstek dışı allowlist, bounded girdi, deterministik yönlendirme ve varsayılan kapalı exact cache içeren dört yerel işlem uygulandı. [Prototip ve komutlar](../../experiments/local_capabilities/README.md) · [Araştırma kararı](CONTRACT_AND_PROTOTYPE.md)

## Envanter ve doğrulama

[Birleşik yöntem indeksi](METHOD_SOURCE_INDEX.csv) · [Durum](WAVE4_STATUS.json) · [Sayfa 2 adayları](discovery/PAGE2_CANDIDATES.csv) · [Arama log’u](discovery/PAGE2_SEARCH_LOG.jsonl) · [Checksum](SHA256SUMS)

Prototype 18 unit/entegrasyon testini, bunun içindeki 256 bağımsız graf oracle karşılaştırmasını ve ayrı 384 sentetik isteği geçti. Hiçbir sağlayıcı çağrısı yapılmadı. Gerçek agent görevlerindeki harici token ve maliyet farkı, Windows/macOS ve üretim entegrasyonu NOT_RUN. Belirsiz lisanslı araştırma kaynakları içeriye alınmadı.
