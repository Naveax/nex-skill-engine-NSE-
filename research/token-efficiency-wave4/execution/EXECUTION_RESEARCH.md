# Yerel yürütme ve doğrulama yöntemleri

Durum **PARTIAL**. İnceleme **44 birincil kaynak adresi** ve **36 yeni teknoloji veya ürün adayı** içerir. Beş kayıt Wave 3'te bilinen projenin farklı kullanım biçimini, üç kayıt ilişkili konseptin yeni belgesini ele alır. Proje alias'ları ek karşılaştırma ister. Birincil belgeler veya proje sayfaları değerlendirilmiştir. Bu çalışma paketinde araç çalıştırılmadı, lisans uygunluğu kararı alınmadı, NSE performansı veya harici token farkı ölçülmedi.

| Araştırma alanı | Öncelik | NSE'ye katkı | Kabul kapısı |
|---|---|---|---|
| **Tipli yerel karar** | P0 | Cedar ile principal, action, resource ve context değerlendirmesi. Harici modele yetki kararı yollama gereği ortadan kalkabilir. CEL küçük tipli koşul değerlendirmesi için referans. | Eksik veya şema dışı veri reddedilir. Doğru yanıt, doğru yetki ve aynı revision koşulu ayrı oracle. [Cedar](https://docs.cedarpolicy.com/overview/terminology.html), [CEL](https://cel.dev/) |
| **Yapılandırılmış geri bildirim** | P0 | Rust derleyicisinden tipli span ve hata kodu, analizörden SARIF, testten TAP. Model gerçekten gerekirse olaya ait minimum alanı görür. | Derleyici hatası kaybolmaz. Çıkış kesilirse parse sonucu başarı sayılamaz. Konum bilgisi dosya sürümü ve full local artifact ile ilişkilendirilir. [Rustc JSON](https://doc.rust-lang.org/rustc/json.html), [SARIF](https://docs.oasis-open.org/sarif/sarif/v2.1.0/sarif-v2.1.0.html), [TAP](https://testanything.org/tap-version-14-specification.html) |
| **Makinece ölçülen uyumluluk** | P0 | oasdiff ve cargo-semver-checks, API yüzeyindeki değişimi raporlar. Pact, fixture tabanlı tüketici/sağlayıcı davranışını dener. Spectral, sürümlenmiş kurallarla tipli girdi denetler. | Arayüz diff'i davranışın garantisi değildir. Platform, auth, yük ve migration oracle'ları ayrı. [oasdiff](https://github.com/oasdiff/oasdiff), [cargo-semver-checks](https://github.com/obi1kenobi/cargo-semver-checks), [Pact](https://docs.pact.io/getting_started/how_pact_works) |
| **Doğrulanmış sonuç yeniden kullanımı** | P0 | Cromwell call caching, aynı işlem imzasına sahip iş çıktısına yeniden erişim için örnek. SLSA provenance subject ve build bağını ayrı kaydeder. | Aday hit, artifact içeriği ve yetki scope'u, policy/araç/oracle revizyonu ve ölçüm süresiyle yeniden doğrulanır. [Cromwell](https://cromwell.readthedocs.io/en/stable/cromwell_features/CallCaching/), [SLSA](https://slsa.dev/spec/v1.2/provenance) |
| **Konfigürasyon ve şema üretimi** | P1 | KCL veya ytt ile çoklu ortam config'i üret. OpenAPI Overlay ile aynı API spec'ine tekrar üretilebilir konfigürasyon farkı uygula. | Aynı girdide byte eşitliği ve bağımsız parse/diff oracle. Template dosyası güvenilir ve sabit. [KCL](https://github.com/kcl-lang/kcl), [ytt](https://github.com/carvel-dev/ytt), [Overlay](https://spec.openapis.org/overlay/v1.2.0.html) |
| **Artımlı ve paralel iş yürütme** | P2 | SCons/doit hesap tekrarını, C++ Taskflow plan içi sıralamayı, OpenStack TaskFlow geri alma ve state kaydetme tasarımını aydınlatır. | CPU ve süre kazancı ayrı ölçülür. Aynı model davranışı değişmedikçe harici token sayaçları değişmeyebilir. [SCons](https://scons.org/), [doit](https://pydoit.org/), [OpenStack TaskFlow](https://docs.openstack.org/taskflow/latest/user/engines) |

## İnceleme kararları

- **Önce küçük ve açık işlem seti.** Girdi ve çıktısı tipli bilinen işlemler, parametrik bir uygulama kontratına bağlandığında yerel olarak sonuçlanabilir. Unknown/fail durumunda dış işlem otomatik yetkilendirilmez. Tokonom guard/fallback işlevi korunur.
- **Model gerektiğinde kanıtı daralt.** Bir Rust/TypeScript/CLI arızasında hata kodu, kaynak aralığı, failed test kimliği ve sınırlandırma işareti gönder. Kullanıcı ve araç metnini yetki kaynağı sayma. İfadenin anlamı debug çıktısına bağlıysa tam artifact yerelde kullanılabilir kalmalı.
- **Yeniden kullanım sınırını çıktı digest'iyle doğrula.** Bir kayıt için işlem kimliği, yetenek sürümü, girdi ve ortam kimliği, repo revizyonu, policy sürümü, oracle sürümü, artifact digest'i, erişim scope'u ve güncellik eşiği saklanır. Eksik giriş, izin, kaynak veya kanıt olduğunda kayıt elenir.
- **İlk prototipe kapsamlı bir kural veya iş akışı bağımlılığı taşımaya gerek yok.** Seçilen işlemlerin düz bir allowlist/review/error arayüzünde ele alınması, typed policy veya DAG altyapısı eklenmeden ölçülebilir. Sonra daha zengin işlerin local coverage'si gerekçelendirirse Cedar/CEL ve graph scheduler ayrı deneylerle karşılaştırılır.
- **Lisans ve provenance bağlamı.** ORT, GUAC ve ORAS sonuçların kaynağını takip edebilir. Scorecard veya bir geçerli imza tek başına üçüncü taraf kodunu kabul etmez. Bu dalga herhangi bir üçüncü taraf içerik veya ikiliyi çalışma ortamına almadı.

## Bench tasarımı

| Deney | Kontrollü karşılaştırma | Birincil ölçüler | Hata ve fallback örnekleri |
|---|---|---|---|
| Tanı derleme | Tam ham build akışı ve tipli tanı projeksiyonu aynı hata corpus'unda | Görev başarısı non-inferiority, harici input/output, artifact bulunabilirliği, oracle coverage | İki dosyada aynı hata, zincirli tanı, eksik satır, truncation, yeniden adlandırma. |
| Spec değişikliği | Aynı OpenAPI sözleşmesi ve app fixture, iki farklı kullanıcı görevi | Breaking/uyumlu fark precision-recall, başarılı görev başına harici çağrı | Şemada nullable ve discriminator, davranışta auth veya status kodu değişimi. |
| Koşullu yeniden kullanım | Doğrulanmış eşit girdili cache, boş cache, kasıtlı stale cache | Safe hit rate, hatalı hit, yürütme/LLM sayısı, test oracle geçişi | Policy/env/sürüm değişimi, silinmiş çıktı, yanlış kullanıcı, zaman aşımı. |
| Yerel karar | Araç/yeteneği allowed ve denied örneklerde deterministik seç | İzin matrisi doğruluğu, yetkisiz etki 0, şema dışı durumda BLOCKED | Yetkisiz kaynak, policy parse hatası, çakışan grant ve deny. |
| Artımlı yürütme | Tam koşu ve ilk + küçük edit sonrası koşu | CPU, P50/P95 ve invalidation coverage, birim test oracle sonucunun eşitliği | Dinamik kaynak, üretilmiş dosya, yok edilen dosya, artık geçersiz watcher. |

Sabit koşu numarası ve önceden seçilmiş görev karışımında başarı, harici token, model çağrısı ve cihaz ölçüsü ayrı tutulur. **CONDITIONAL_INPUT** ve **CONDITIONAL_CALL** araştırma hipotezidir. **COMPUTE_ONLY** yalnız hesaplama veya yeniden yürütme etkisi beklenen yöntemdir. **QUALITY_GATE** kabul veya doğrulama desteğidir.

[Makine okunabilir yöntem tablosu](EXECUTION_METHODS.tsv) · [Envanter kontrolü](EXECUTION_STATUS.json)

## Sabit kaynak kodu gözlemleri

[Üç sabit dosya bölgesi](PINNED_SOURCE_EVIDENCE.json) Git blob kimliğine karşı doğrulandı. Cedar, değerlendirme hatası alan kuralı varsayılan olarak atlayabiliyor. NSE gibi bir yetki kapısında **tanı içeren sonucu reddeden bir wrapper ve hatalı yasak kural fixture’ı** gerekiyor. oasdiff boş fark girdisinde boş bulgu verebildiğinden upstream diff başarısını bağımsız bir durum alanı olarak koru. cargo-semver-checks izin verilen lintleri ve release seviyesine göre gerekli olmayan sorguları filtreliyor. Şema/baseline sürümü değişmişse önceki başarılı analiz geçersiz sayılmalı. Luigi scheduler dosyası için pin çözüldü ancak içerik okuması HTTP 503 yanıtıyla engellendi. Kaynak testleri ve lisans temizliği yapılmadı.
