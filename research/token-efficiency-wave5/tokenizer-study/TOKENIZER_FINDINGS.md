# Türkçe araç çıktısı üzerinde tokenizer deneyi

## Deney

64 sentetik JSON araç çıktısı üretildi. Bunların 32’si Türkçe, 32’si İngilizce. Tanı, bağımlılık, kod ve test kategorileri dengeli. Üç tokenizer ve dört gösterim biçimiyle 768 sayaç kaydedildi.

- Girintili UTF-8, tam belge.
- Girintisiz UTF-8, tam belge.
- Girintisiz, ASCII Unicode kaçışlı tam belge.
- Girintisiz UTF-8, sözleşmede bilinen üç hedef alana indirgenmiş belge.

Tam biçimlerde 192 JSON eşitlik kontrolü ve hedef alan seçiminde 64 oracle eşitlik kontrolü geçti. Token sayacı OpenAI cl100k_base ve o200k_base için tiktoken 0.12.0, Qwen2.5-Coder-7B-Instruct için sabit tokenizer.json revizyonu ve tokenizers 0.21.4 kullandı. Model ağırlığı indirilmedi. Ölçüm Python ağ ve alt süreç olayını reddeden audit hook ile yerelde çalıştı. Bu, işletim sistemi izolasyon testi değildir.

| Dil ve tokenizer | Girintili UTF-8 | Girintisiz UTF-8 | Girintisiz ASCII kaçışlı | Seçilmiş alanlar |
|---|---:|---:|---:|---:|
| TR cl100k_base | 22.736 | 17.160 | 26.652 | 1.632 |
| TR o200k_base | 19.888 | 14.408 | 25.580 | 1.392 |
| TR Qwen2.5-Coder | 21.028 | 15.452 | 32.588 | 1.496 |
| EN cl100k_base | 16.268 | 10.692 | 10.692 | 1.016 |
| EN o200k_base | 16.360 | 10.880 | 10.880 | 1.056 |
| EN Qwen2.5-Coder | 16.324 | 10.748 | 10.748 | 1.048 |

Türkçe tam belgede girintisiz UTF-8 token azalması %24,5–27,6. Türkçe ASCII kaçışlı biçim, girintisiz UTF-8’e göre %55,3–110,9 daha fazla token. Bu İngilizce fixture’larda bütün karakterler ASCII olduğu için kaçış farkı sıfır.

Seçilmiş alanlar Türkçe örneklerde toplamın yaklaşık %92,8–93,0’ını kaldırdı. Bu fixture hedefi üç alanı okumak üzere önceden tanımlandı. Çıkarılan alanlarda günlük ve kod gibi veriler var. Agent bütün içeriğe ihtiyaç duyuyorsa seçim kusurlu olur. Yüzde, gerçek iş yükü veya kalite ölçümü değildir.

## Tokonom’da sınanacak bileşen

Mevcut Tokonom tarafından zaten daraltılan çıktı için marjinal iyileşme ayrıca ölçülmeli. Kayıpsız UTF-8 JSON bir taşıma seçeneği olabilir. İçerik alanı eksiltme için araç sözleşmesi, gerektiğinde ham kayıt erişimi ve verilen görevde bağımsız başarı eşiği gerekir. Akış veya cache bütünlüğü yalnız toplamsal tokenizer sayacı ile kanıtlanamaz.

## Tekrar

Linux x86_64 Python 3.12.16 üzerinde geçerli wheel dosyalarının SHA-256 değerleri PyPI sürüm metadatasıyla doğrulandı. OpenAI rank dosyaları tiktoken v0.12.0 kaynak hash’lerine, Qwen JSON sabit revizyon ve gözlenen içeriğe bağlı. [Varlık manifesti](ASSET_MANIFEST.json), [ham ölçümler](TOKEN_MEASUREMENTS.csv), [özet](TOKEN_MEASUREMENT_SUMMARY.json).

    python prepare_assets.py /tmp/nse-w5-assets > /tmp/nse-w5-asset-observations.json
    python -m pip install --no-index --no-deps --target /tmp/nse-w5-libs /tmp/nse-w5-assets/wheels/*.whl
    PYTHONPATH=/tmp/nse-w5-libs python measure.py /tmp/nse-w5-assets /tmp/nse-w5-results

prepare_assets.py için packaging kütüphanesi gerekir. Farklı platformun wheel hash’i farklı olabilir. Sürüm ve mimariye özgü manifest karşılaştırması bu durumda yeniden üretilmeli. Ücretli API, model başarısı, fiyat ve cache read/write sayaçları ölçülmedi.

İlk ölçüm dosyaları üretildikten sonra çalışma ortamı yenilendi ve geçici wheel/rank dizini yoktu. Bütün deney yeniden çalıştırılamadı. Kaydedilmiş 768 ham satır ile 24 özet satırının toplamları bağımsız tekrar doğrulandı.
