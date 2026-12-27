# Araştırma ile prototip arasındaki bağlantı

| Hipotez | Dalga 4 yaklaşımı | Kanıt sınırı |
|---|---|---|
| Şema, tür ve yeteneği belli işi yerelde tamamla. | JSON Pointer, açık CSV sütunları, Python AST sembolü, bağımlılık grafiği. | Tipli ve sentetik işler doğrulandı. Genel kullanıcı niyetini çözme henüz ayrı. |
| İşlem sonucu yeniden kullanılabilir. | İsteğin tam, sürümlü kimliği ve aynı oturumda bounded exact cache. | Repo, dosya veya dış etkili sonuçlar için revizyon ve provenance koşulu henüz uygulanmadı. |
| Tek yerel arama gerekli bilgiyi verir. | Yapısal konum, AST kaynak satırı, test grafiğinde ters erişim. | Biçimler sınırlı. Dinamik bağımlılıkta tam doğrulama kapısı sürer. |
| Belirsiz ve reddedilen işlem ayrı davranır. | Giriş ve politika reddi ayrı, bilinmeyen yetenek FALLBACK_REQUIRED döner. | Prototip model sağlayıcısı çağırmaz. Dış gönderme ve veri kapsamı host politikasına bağlıdır. |
| Maliyet, bağlam hacminden bağımsız olarak kontrol edilmelidir. | Aynı kalite oracle’ı, cache kırılımı, output/reasoning ve yerel hesaplama ayrı ölçüm. | Uçtan uca NSE ölçümü yapılmadı. |

## Entegrasyon sırası

1. Yetenek kimliği, araç sürümü, izinli veri kapsamı ve tekrarlanabilir çıktı biçimini host sözleşmesinde sabitle. Mevcut Tokonom budget, retry ve duplicate-send kapılarını koru.
2. İki dilde üç açık test deposunda aday test listelerini shadow olarak üret. Gerçek bağımlılık ile aday grafiği kıyasla. Atlanan ilgili test, dinamik bağlantı, re-run ve süreyi kaydet.
3. Kaynak lisansı, repo commit, lockfile, yetenek ve policy sürümü ile oracle sonucuna bağlı küçük doğrulanmış çözüm örneği kur. Benzerlik araması aday bulabilir. Uygulama ve bağımsız test ayrı aşamalardır.
4. Sıfır harici çağrıyla bağımsız kalite eşiğini geçen gerçek görev oranını, başarılı görev başına cache/uncached token, USD ve yerel kaynak kullanımını ölç.

[Kaynak sicili](contracts/CONTRACT_SOURCES.tsv) · [Çalıştırılabilir pilot](../../experiments/local_capabilities/README.md)
