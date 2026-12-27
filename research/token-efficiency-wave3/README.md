# NSE token ekonomisi, araştırma dalgası 3

26–27 Aralık 2026, Europe/Istanbul. Durum: **PARTIAL — araştırma checkpoint’i**.

Bu dalga harici modelin okuduğu, ürettiği veya tekrar çözmesi gereken işi azaltan kaynakları inceler. İnceleme yazılım geçmişi ve veri setlerini, makinece okunabilen referans verisini, yerel araçları, kod erişimini, çağrı ekonomisini ve Tokonom’a entegrasyon kararlarını kapsar.

| Ölçüm | Sonuç | Kapsam |
|---|---:|---|
| GitHub sorgusu | 40/40 | İlk sayfa, en fazla 100 sonuç. 15 sorguda sonraki sayfa bulundu. |
| GitHub metadata gözlemi | 2.068 | Tekrarlı sorgu isabetleri dahil. |
| Aday GitHub depo URL’si | 1.917 | L0, uygunluğu topluca onaylanmadı. |
| Kanıtı kaydedilen kaynak satırı | 560 | İnceleme seviyeleri ve çapraz referanslar satır bazında. |
| Tekil birincil kaynak URL anahtarı | 529 | 6 grup, gruplar arası örtüşme var. DOI ve platform takma adları tümüyle çözülmedi. |
| Doğrulanmış araç kaynağı | 218 | Repo kimliği veya resmi sayfa. Sürüm, özellik ve kullanım koşulları eşit derinlikte incelenmedi. |
| Veri kaynağı envanteri | 98 | 51 doğrudan Hugging Face metadata yanıtı. |
| Kod bağlamı kaynağı | 93 | Ek bağlam referansları ayrı ve örtüşebilir. |
| Model ekonomisi kaynağı | 95 | 89 akademik çalışma ve 6 sağlayıcı kaynağı. |
| Commit sabitlenmiş bileşen | 24 | 19 depo, kapsamlı L3 seviyesine yükseltilmedi. |
| Yeni kurulan skill | 0 | Araştırma teslimi. |
| NSE uçtan uca token testi | NOT_RUN | Ücretli model çağrısı 0. |

Aday keşfi, kaynak incelemesi ve bileşen kanıtı ayrı ölçüm kümeleridir. Arama sırasının ilk 10 sorgusu 331, son 10 sorgusu 781 yeni aday URL üretti. Sorgu aileleri değiştiği ve her sorguda yalnızca ilk sayfa alındığı için bu örnekten doygunluk çıkarılamaz. Sonraki sayfalar ve alternatif platform taramaları açık araştırma alanıdır. Var olan 302.944 URL’lik önceki birleşik indeks ile karşılaştırmada 143 tam aday eşleşmesi bulundu. Yeni görünen URL’leri benzersiz proje, doğrulanmış özellik veya benzersiz çözüm olarak saymak için ek inceleme gerekir.

## Okuma sırası

1. [Araştırma ve entegrasyon kararları](RESEARCH_SYNTHESIS.md)
2. [Ölçüm planı](BENCHMARK_AND_ACCEPTANCE.md)
3. [Kaynak indeksi CSV](SOURCE_INDEX.csv)
4. [Bileşen kanıtları](PINNED_DONOR_INDEX.json), [çalışma durumu](WAVE3_STATUS.json) ve [checksum manifesti](SHA256SUMS)

Alt araştırma dosyaları deterministik araç matrisi, veri kaynağı kullanım koşulları, bağlam iddiaları, Tokonom özellik kararları ve akademik çalışma kanıtlarını içerir. Temel envanter ve ekler bu dalda yer alır. Tam aday listesi ve metadata ekleri ayrı araştırma paketinde tutulur. Keşif log’u arama sınırlarını ve gözlemleri korur. Kurumlara ait proje örnekleri sentetiktir, dosyalar kişisel proje verisi içermez.

## Kanıt sınırları

GitHub kimlik yanıtı bağımlılık, lisans veya çalışma garantisi vermez. Doğrudan dataset metadata sayıları yayıncı metadatasıdır. APIs.guru ve SchemaStore indeks satırları bu dalgada sayılan kayıtlar, bütün spec/schema içerikleri ve lisansları henüz incelenmedi. Dört deterministik kaynak okuması engellendi. Kod bağlamı incelemesinde ayrıca bir hedef dosya yolu doğrulanamadı. Preprint sonuçları görev, fiyat, model ve cache koşullarına bağlıdır. Büyük corpus içerikleri indirilmedi veya çalıştırılmadı.

## Ek araştırma

Ek üç envanter 136 kaynak satırı, ana envantere göre 135 yeni birincil URL anahtarı ve 6 kaynak kod bölgesi ekledi. Birleşik sayaç 664 URL anahtarı ve 30 sabit commit’li bileşendir. URL takma adları ve proje ile dokümantasyon adresleri ayrı kalabildiği için bunlar benzersiz proje sayısı olarak kullanılmaz.

- [Artımlı işlem ve etki analizi](extended/incremental/INCREMENTAL_REPORT.md)
- [Runtime ve gereksiz çağrıları azaltma](extended/runtime/RUNTIME_FRONTIERS.md)
- [GitHub dışı kaynaklar](extended/non-github/NON_GITHUB_FRONTIERS.md)
- [Ek araştırma sayaçları](extended/EXTENDED_STATUS.json)
- [Araştırma devri](NEXT_AGENT_HANDOFF.md)
