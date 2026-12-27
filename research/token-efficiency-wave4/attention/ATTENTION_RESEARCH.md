# Dalga 4 — Bağlam seçimi, geri yüklenebilir çalışma durumu ve araç politikası

40 ayrı birincil URL kaydı, 36 doğrudan erişilen belge veya çalışma, 4 yalnız arama indeksindeki birincil özet. Dalga 3 ile normalleştirilmiş URL karşılaştırmasında 39 URL eşleşmedi, 1 URL önceden vardı. Aynı projenin daha ayrıntılı dokümanı yeni URL olabildiği için proje sayısı bu değerlerden çıkarılamaz. Dört indeks kaydı, tam metin doğrulaması gerektiren adaylardır. Ücretli model çağrısı yapılmadı, yayın ölçümleri NSE üzerinde üretilmedi.

## Aynı bağlam bütçesinde neyi korumalı?

- **Yama yazılan dosyayı değiştirmeden göster.** CQ2-CARE çalışması aynı görev bağlam bütçesiyle 300 SWE-rebench issue üzerinde GPT-5.6 ile %43,7, Claude Opus 5 ile %46,7 çözüm oranı bildirdi. İki modelde de en iyi sıkıştırıcıya karşı fark **+6,3 yüzde puandı**. Çalışmadaki test başarısı, gerçek API tasarrufu ölçüsü değildir. NSE, değiştirilecek dosyanın tam ve doğrulanabilir metnini, salt okunur keşif parçalarından ayrı ele almalı. [Yazarın tam metni, özet ve §1](https://borowiecki.dev/pdf/2610.21073)
- **Yinelenen araç çıktısını anahtar ve geri yükleme noktasıyla taşı.** ReFold kaydedilmiş komut ve çıktıyı tekrar yürütmeden geri getiren bir yaklaşım sunuyor. Proje sayfasında tam geçmişe karşı ortalama görev tokenında **%48** ve medyan oturum peak KV cache kullanımında **%52** azalma öne çıkarılıyor. Bunlar mini-swe-agent ve Qwen/vLLM düzenine ait, bulut tarifesine taşınamaz. Değişiklik göstermeyen kaynakla aynı çıktının iki kez üretilmesi aynı şey değildir. Sürüm, içerik ve yetki referansı eşleşmelidir. [ReFold, Results ve Restore](https://yupengsu.github.io/ReFold/)
- **Aktif bağlam, toplam token ve fatura üç ayrı ölçü.** Context-Folding, Deep Research ve SWE deneylerinde ReAct ile benzer veya daha iyi sonuçta **10 kat küçük aktif bağlam** raporluyor. Sistem eğitilmiş politika ve süreç ödülleri kullanıyor. AgentFold da iki ayrı web benchmark sonucu taşıyor. İkisi yerel düşük bağımlılıklı prototipe bileşen aktarımı için hazır kanıt değil. [Context-Folding](https://arxiv.org/abs/2510.11967) · [AgentFold](https://arxiv.org/abs/2510.24699)
- **Faturalama karşı örneği.** Bir çalışma araç çıktısında **%38,4 daha az gönderilen token** ve **%6,8 daha yüksek faturalı maliyet** ölçtü. Örnekler arasında token ve maliyet azalması korelasyonu **r=0,15**. CompactionBench'te üretim oturumu verisinde sıkıştırma öncesi medyan cache hit oranı %99,0, sonrasında %27,0 raporlandı. Kaynak koşulları farklı ve yüzdeler birleştirilemez. [Token Reduction Is Not Cost Reduction](https://arxiv.org/abs/2607.12161) · [CompactionBench §2.3–3](https://www.preprints.org/manuscript/202611.0780)

## Checkpoint ve replay

**Oturum başına tek geçmiş sahibi.** Harici sağlayıcının önceki cevap kimliği isteği küçültebilir, OpenAI zincirde önceki giriş tokenlarının hâlâ ücretlendiğini belgeliyor. SDK referansında istemci geçmişi ile sunucu devamı beraber kullanıldığında bağlam yinelenebiliyor. Her sağlayıcı adaptörü için sahiplik ve ücret sayacı ayrı doğrulanmalı. [OpenAI Conversation State](https://developers.openai.com/api/docs/guides/conversation-state) · [SDK state ownership](https://github.com/openai/openai-agents-python/blob/main/.agents/references/conversation-state-ownership.md)

**Durum kaydı ile eylem tekrarını ayır.** Bir geçmiş kaydı, modelin veya araç çağrısının tekrar çalıştırılmasına izin vermez. Sadece doğrulanmış, değişmez ve yeniden erişim yetkisi olan kayıt geri getirilir. Elektrik kesintisi veya timeout sonrası eylemin tamamlanıp tamamlanmadığı bilinmiyorsa yeni çağrı öncesi durum uzlaştırılır. Restate eski adımın bağlantı kopunca bir süre yeni denemeyle eşzamanlı kalabileceğini belgeliyor. Temporal'ın event-history replay testi, bir şema veya orkestratör sürümü farklı dallara giderse CI'da tespit edebilir. [Restate Durable Steps](https://docs.restate.dev/develop/ts/durable-steps) · [Temporal Python Testing](https://docs.temporal.io/develop/python/best-practices/testing-suite)

Önerilen yerel kayıt alanları, eylem kimliği, giriş/çalışma ağacı snapshot kimliği, yetki kapsamı, araç sürümü, beklenen çıktı sözleşmesi, doğrulayıcı sürümü, tamamlanma durumu ve çıktı işaretçisi. Ham kayıt görev yetkisini taşır. Başka kullanıcı, çalışma alanı veya revizyona cevap olarak sunulmadan önce yeniden kimlik ve yetki kontrolü gerekir. Checkpoint'in rollback edilmesi, dış etkilerin geri alındığı anlamına gelmez. Prototipte yazma etkisi ve harici resume sonradan doğrulanacak davranışlar olarak kalmalı.

## Araç tanımları ve doğrulama

| Yöntem | Uygulama adayı | Ölçü |
|---|---|---|
| Aşama bazlı izinli araç seçimi | Salt okunur araçlar için intent ve capability tablosu. Belirsiz veya yetki dışı istekte kontrollü fallback. | İhtiyaç duyulan araçların kapsama oranı ve yanlış seçilen araçlar |
| Ertelenmiş şema yükleme | Büyük katalog yerine iş için gereken şemaları al. Sabit tool-definition prefix kullanan yönteme karşı test et. | Şema input tokenı, cache-read tokenı, ek discovery çağrıları |
| Tipli sonuç | Araç validasyonu, iş kuralı ve çağrı yetkisi için ayrı sonuç. Invalid JSON ile geçerli ama yanlış veriyi farklı sınıfla. | Şema başarı oranı, semantik hata, retry tüketimi |
| Yerel deterministik guard | Bilinen action ve girdi için sabit, sağlayıcıdan bağımsız önkoşul. Tanınmayan şema ve motor sonucu güvenli reddedilir. | Yetkisiz yürütme sayısı ve model gerektiren görev oranı |

MCP-Zero APIBank'te %98 token azalması bildiriyor. Claude dokümanı tipik çok sunuculu araç tanım yükünün %85 üzeri düşebileceğini belirtiyor. Paydalar farklı ve sonuçlar NSE'nin toplam faturalı maliyetine çevrilemez. OpenAI sabit tool tanımları altında izinli alt kümeyi değiştirerek prompt cache'in korunabileceği bir başka yaklaşım belgeliyor. Üçünü aynı işlerin tamamını kapsama ve gerçek maliyet üzerinden karşılaştır. [MCP-Zero](https://arxiv.org/abs/2506.01056) · [Claude Tool Search](https://platform.claude.com/docs/en/agents-and-tools/tool-use/tool-search-tool) · [OpenAI Function Calling](https://developers.openai.com/api/docs/guides/function-calling)

Grammar-constrained decoding yapısal doğruluğu artırabilir, geçerli bir yapı yanlış fonksiyon veya değer taşımayı sürdürebilir. DOMINO'nun yaklaşık 2 kat hız bulgusu bazı yerel üretim koşullarına ait, token tasarrufu değil. Modelin seçtiği araç kimliği ve verisini sunucu çıktısından gelen talimat olarak yürütme. İstemci ve uygulama doğrulaması ayrı katmanlarda kalır. [DOMINO](https://arxiv.org/abs/2403.06988) · [Grammar-Aligned Decoding](https://arxiv.org/abs/2405.21047) · [MCP Tools](https://modelcontextprotocol.io/specification/2025-11-25/server/tools)

## NSE deney sırası

1. **A/B bağlam kolları.** A kolu mevcut hedefli okuma. B kolu aynı token bütçesinde düzenlenecek dosyanın bütün ve değişmez metnini tutar. C kolu B + tekrarlanan kayıtların geri getirilebilir işaretçileri. Yerelleştirme, patch apply, bağımsız test başarısı, toplam harici token ve USD kaydedilir.
2. **İki farklı oturum şekli.** Tek uzun görev ve birden fazla kullanıcı devam turu. İki veya daha çok compaction olayı gören oturumlar ayrı kohortta raporlanır. Soğuk ve sıcak run aynı sayaçta birleştirilmez.
3. **Checkpoint kabul kapısı.** Restart, eksik checkpoint, eski şema, yanlış snapshot, başka kullanıcının output referansı, kayıp yanıt ve byte eşleşmeyen restore için olumsuz test. Son durumda otomatik tekrarın yan etki üretmediği doğrulanmalı.
4. **Araç menüsü ablasyonu.** Tüm izinli katalog, sabit tanım + izinli alt küme ve ertelenmiş şema karşılaştırılır. Araç geri çağırma, hata, ek tur, çıktı doğrulama ve fatura farkı ayrı kaydedilir. Sıfır modelden başlayan sabit yerel şema, model gerektiren arm'dan ayrı ölçülür.

Öncelik, model çağrısı gerektirmeyen deterministik adımlar, sonra geri alınabilir bağlam seçimi, ardından sağlayıcıya özel compaction ve araç keşfi deneyleridir. Kısıtlı kanıtlı deney yöntemleri varsayılan davranışa doğrudan eklenmez.

[Makine envanteri](ATTENTION_METHODS.tsv) · [Durum sayaçları](ATTENTION_STATUS.json)
