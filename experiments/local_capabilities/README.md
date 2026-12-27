# NSE yerel yetenek prototipi

Yerel ve sağlayıcıdan bağımsız, standart Python kütüphanesiyle çalışan deneysel yürütücü. Kaynak ve veri, host üzerinden istek içeriği olarak gelir. Python girdi metni parse edilir. Ağ, shell, kullanıcı dosya sistemi ve model erişimi için adaptör bulunmaz.

## Çalıştırma

Python 3.10+ gerekir. Bu dalgada Linux/Python 3.12.16 doğrulandı.

    printf '%s\n' '{"version":1,"capability":"json.select","args":{"document":{"ports":[8080,8443]},"pointer":"/ports/0"}}' \
      | python experiments/local_capabilities/nse_local.py --allow json.select

    PYTHONDONTWRITEBYTECODE=1 python -m unittest discover -v -s experiments/local_capabilities
    PYTHONDONTWRITEBYTECODE=1 python experiments/local_capabilities/check_workload.py

| Yetenek | Argümanlar | Yerel çıktı |
|---|---|---|
| json.select | document, pointer | JSON Pointer tabanlı bir değer. Boş pointer kök, URI fragment sözdizimi kapsam dışı. |
| csv.sum_int | text, group_by, value | Belirtilen sütunla gruplanmış tamsayı toplamları ve satır adedi. |
| python.symbol_outline | source, symbol | Benzersiz üst düzey sınıf veya fonksiyonun başlangıç ve bitiş satırı. |
| tests.affected_candidates | dependencies, changed, tests | Verilen grafikten etkilenen testler. Döngü desteklenir. Release için tam suite kapısı devam eder. |

Host, geçerli yetenek listesini **istek dışından** belirler. CLI için --allow, Python için LocalSession(allowed_capabilities=...). Kullanıcı veya model JSON üzerinden yetki ekleyemez. Varsayılan CLI yetkisi boştur.

| Çıkış kodu | Durum | Anlam |
|---|---|---|
| 0 | LOCAL_SUCCESS | Sonuç yerel olarak döndü. |
| 2 | REJECTED | Girdi veya yetki hatası. Host otomatik fallback yapmamalı. |
| 3 | FALLBACK_REQUIRED | Geçerli zarf içinde bilinmeyen yetenek. Bu bir durum işareti. Gönderim kararı ve bütçe harici host politikasına ait. |

Girdi 64 KiB, JSON derinliği 24, çıktı zarfı en fazla 64 KiB (son newline hariç). JSON sayıları güvenli tamsayı aralığıyla sınırlı. Tekrarlı JSON anahtarları, geçersiz UTF-8 ve ondalıklı/sonsuz sayılar reddedilir. CSV satırı 2.048, grup 512, grafik düğümü 512 ve toplam kenar 4.096. Cache varsayılan kapalı. Kütüphane arayüzünde en fazla 32 girdilik tam isabet cache’i açılabilir. Her LocalSession tek yetki alanı ve tek thread içindir. Cache anahtarı sürümlü tam isteğin iç temsilidir. Kalıcı veya cross-tenant reuse kapsam dışı. İç temsil RFC 8785 uyumluluğu iddia etmez.

## Değerlendirme

[İş yükü çıktısı](LOCAL_WORKLOAD_RESULT.json) 384 sentetik istek için beklenen sonucu kaydeder. Testler ters grafiği 256 sabit seed’li grafikte bağımsız erişim oracle’ıyla ve gerçek CLI giriş/çıkışıyla sınar. Linux dışında davranış, çok iş parçacığı, gerçek agent entegrasyonu ve uçtan uca harici token/maliyet ölçümü açık.

Daha büyük kapsamlar için ayrı host yetkisi, parser işlem izolasyonu, gerçek dependency provenance, tool adapter telemetrisi ve provider bütçe kapısı gerekir. Prototipin sabit kayıt defteri üçüncü taraf script veya internetten gelen skill yüklemez.
