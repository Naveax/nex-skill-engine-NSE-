# Tokonom V9 • TV9-1225

Önce aynı oturumdaki V7 ve V8 teslimlerini tamamla ve koru. V8 bekliyorsa V9'u onun önüne alma. V8 görevini bulamazsan komşu Tokonom-V8-20261225-50aab55b paketindeki kendi rol yönergelerini ve exchange-v8 durumunu kontrol et. Mükerrer iş üretme. Dış engelleri BLOCKED olarak kaydet, bağımsız işlere devam et. V7 referansı Tokonom-V7-20261225-f0d4df77. Yeni kodu gerçek proje akışına bağla, çalıştır, hata düzelt, test et ve kanıt teslim et. Sadece plan veya örnek yeterli olmaz.

V7'nin 22.54 kesitinde 196 tamamlanmış çağrıda 247.200 çıktı tokeni görüldü. 2.000 ve üzeri çıktı üreten 31 çağrının 29'unda yazma veya düzenleme vardı. Bu sayı potansiyel tasarrufu göstermez. Aynı kalitede kabul edilmiş görev başına toplam bedeli ve süreyi azalt. Önce V8 raporları ve gerçek girişleri incele. Var olan mekanizmayı geliştir, ikinci bir yönlendirici kurma.

## Çalışma sınırı ve yöntem

Başlangıç ve bitişte proje, dal, HEAD, durum, diff, erişilebilen PR, issue ve CI kontrolü yap. Git olmayan dizinlerde kaynak manifesti çıkar. Başkasının değişikliklerini, eski çıktıları ve çalışan oturumları koru. Mükerrer CI yok. SHA256SUMS ve node --test core/policy.test.mjs ile paketi doğrula. core/policy.mjs işlevlerini ilgili projenin diline uyarla ve parite testi yaz. Geçici paket klasörüne çalışma zamanı bağımlılığı ekleme. Yalnız kendi proje alanına ve kendi exchange-v9 klasörüne yaz. Veosky, Cleaner ve diğer projelere dokunma.

Varsayılan off ve geçersiz mod off. V8 davranışı birebir korunur. shadow yalnız yerel hesapla gözlem yapar, ek ağ, model turu, fatura, rezervasyon veya proje değişikliği yaratmaz. active yalnız izole geçici test kopyasında. Canlı ayar veya servis değişikliği, push, merge, dağıtım, yeni ajan, ücretli deneme, Batch API, gerçek hesap, gizli anahtar, tarayıcı, pano, dışarıya kod gönderme yok. Harici kurulum betiği çalıştırma. Otomatik ücretli geçiş kapalı. Gizli bilgi, ham oturum, kaynak kodu ve tanınabilir kullanıcı verisini ortak kayda koyma.

## Ortak sözleşme

Her taraf önce kendi HANDOFF.md dosyasını yayımlasın. TV8 arayüzü korunur. İki taraf desteklerse ayrı tv9.router_nex_handshake.v1, contractVersion "9.0" ve isteğe bağlı v9 bildirimi kullan.

    {"v":9,"run":"TV9-1225","mode":"shadow","action":"baseline","reason":"missing_evidence","cap":null}

Eylemler baseline, local, review, hold, replan, stop-optional, rollback-v8. Yerel kimlik, izin, bütçe, kaynak, onay ve teslim kanıtları bildirimle sağlanamaz. Birden çok karar varsa önce yetki ve belirsiz yan etkileri denetle, sonra gerileme, ardından kabul ve bütçe. Eksik fiyatta yeni ücretli işe izin verme. cap öneridir. Kodu yarıda kesme. V8 veya bilinmeyen eşte v9 alanı olmadan mevcut izinli yola dön.

NEX kendi exchange-v9/nex/v9_adapter.mjs dosyasında runV9Scenario(caseId,fixtureContext) sunsun. Router kendi exchange-v9/router/compat/nex_v9_bridge.mjs üzerinden tek ortak koşuyu yönetsin. V8 sürücüsünü genişlet. source, runId, timestamp, schema, contractVersion ve iki tarafın kaynak parmak izini eşleştir. Gerçek işleyicilerden iki kanıt olmadan ortak PASS verme.

## 12 ortak kabul vakası

| Kimlik | Doğrulanacak özellik |
|---|---|
| W01 | Aynı yerel API tanımı, farklı giriş sıralarında aynı çıktı. Yol kaçışı ve güvensiz tanım reddedilir |
| W02 | Parametrik testlerde bağımsız beklenen değerler. Hatalı işleyici gerçekten yakalanır |
| W03 | Rapor tekrar üretilebilir. Eksik, çift, eski veya uydurma kanıttan başarı üretilmez |
| W04 | Kabul tamamlandığında yalnız isteğe bağlı turlar kesilir. Eksik kabulde devam |
| W05 | Çıktı bütçesi rezervi korur. Düşük bütçede yarım yama veya sessiz kırpma yok |
| W06 | Sürümlü şablon değişince önbellek iptal edilir. Elle düzenlenen dosya korunur |
| W07 | İzinli yerel düzeltme idempotent. Başarısız testte yalnız kendi yamasını geri alır |
| W08 | Eşzamanlı iki ajan aynı analizi bir kez yapar. Farklı yetki ve revizyonlar ayrılır |
| W09 | API dokümanı ve uygulama arasındaki sapma saptanır. Gizli alanlar sızmaz |
| W10 | İş öncesi maliyette üretim, doğrulama, cache ve kurtarma sayılır. Bilinmeyenler null |
| W11 | Aynı hatada sınırlı tekrar. Yeni revizyonda yeni değerlendirme. Kayıp ACK’de çift gönderim yok |
| W12 | Net kayıp veya kalite gerilemesinde yalnız sorunlu özellik kapanır. V8 dönüşü, off ve shadow doğrulanır |

## Ölçüm ve teslim

V8 ve V9'u aynı kaynak, izin, girdiler ve kabul ölçütleriyle karşılaştır. En az 20 bağımsız eşleşmiş yerel görev hedefle. Üretilen test satırlarını bağımsız görev sayma. Soğuk/sıcak, sıra değişimi, her özelliği tek tek kapatma ve en az bir başarısız örnek ekle. Model turları, yazılan çıktı, araç çağrıları, yeniden deneme, süre p50/p95, başarısız işler dahil toplam gider ve kabul edilen iş başına maliyet ayrı. Yerel, tahmini ve gerçek ölçüm farklı sütunlarda. Go hakkı, nakit gider, token ve abonelik ayrı tutulur. Kayıp veri UNKNOWN. Yüzde hedefini kanıt yerine kullanma. Gerçek fatura, sağlayıcı veya ikinci fiziksel PC gerektiren testler yapılmadıysa açıkça belirt.

Kendi exchange-v9 alt klasörüne HANDOFF.md, AGENT_REPORT.md, FEATURES.json, TEST_RESULTS.json, BENCHMARK.json, PATCH.diff, ROLLBACK.md, RERUN.md ve kaynak manifesti bırak. Yeni dosyaları da kapsa. FEATURES içinde W01–W12 için V8 karşılığı, yeni çağıran, tetiklenme, kanıt, durum ve kalan engel olsun. Otomatik, elle çağrılabilir ve yalnız fixture yollarını ayır. Ortak koşu bekleniyorsa bağımsız teslimi bitir ve bekleyen kısmı işaretle.
