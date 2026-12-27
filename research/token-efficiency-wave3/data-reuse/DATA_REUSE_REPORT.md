# NSE — Skill harici veri kaynakları, doğrulanabilir çözüm tekrar kullanımı

**Tarih:** 2026-12-26. **Durum:** PARTIAL — araştırma, metadata ve birincil kaynak taraması; veri arşivi indirilmedi, program/skill çalıştırılmadı, üretim entegrasyonu ve ücretli model çağrısı yapılmadı.

## Envanter ve kanıt kalitesi

- 98 farklı ana kaynak URL'si, 10 kategori; 51 HF dataset metadata API isteği başarılı, 44 kayıtta dataset-level lisans beyanı var. Bu lisanslar içerideki her dosyanın lisansını çözmez.
- 97 kaynak ana URL'si önceki dört envanterin normalize edilmiş URL kümesinde görülmedi; 1 URL görüldü. Bu **yeni benzersiz veri kümesi** sayısı değildir; takma URL'ler/aynı upstream sürümler eşleştirilmedi.
- 45 kayıt holdout/benchmark; 13 koşullu tekrar kullanım adayı; 29 araştırma adayı; 11 metadata/izin/lisans nedeniyle kısıtlı.
- API'nin split sayılarını, revision SHA ve storage alanını ayrı kaydettik. API'nin yayıncı metadata'sı arşivi okuyarak satırları bağımsız saymak anlamına gelmez. Gated veri erişim sözleşmesi kabul edilmedi.
- 47 kaynak için birincil yayın/README/katalog taraması var fakat ayrı programatik metadata doğrulaması olmadı. Bunları L2/L3 kaynak kod incelemesi olarak saymıyoruz.
- Skill sayısı, toplam benzersiz çözüm ve testten geçen yerel çözüm sayısı **UNKNOWN**. Bu araştırmada yeni skill yüklenmedi; benchmark yapılmadı; NSE üzerinde herhangi bir tasarruf yüzdesi ölçülmedi.

## Yüksek değerli veri adayları — sayıların birimleri farklı

| Kaynak | Yayıncı/API beyanı | NSE kullanım hipotezi | Karar |
|---|---|---|---|
| [CoderForge-Preview](https://huggingface.co/datasets/togethercomputer/CoderForge-Preview) | 258.134 üç kaynak split satırı; 155.144 reward1 subset; yayıncı 51.201 görev, yaklaşık 103 bin başarısız | Başarılı çözümün kısa uygulanabilir edit planını çıkart, negatif kayıtlarla hata kontrolü kur | **Öncelik P0**, test ve lisans kapısı |
| [SWE-rebench V2](https://huggingface.co/datasets/nebius/SWE-rebench-V2) | 32.079 train satırı; 20 dil | Reproducible repo ortamı, önceki issue/patch çözüm arşivi, regression gate | P0, oracle holdout ayrımı |
| [R2E-Gym](https://huggingface.co/datasets/R2E-Gym/R2E-Gym-V1) | 8.101 train satırı | Test ortamı kurulum tarifi ve tekrar edilebilir patch | P0; sentetik/karma görevleri gerçek issue'dan ayır |
| [SWE-smith Python](https://huggingface.co/datasets/SWE-bench/SWE-smith-py) | 50.908 train satırı | Belirli AST değişimi ve regresyon testi aileleri | P0; sentetik bozukluk ile doğal hata ayrı |
| [OpenCodeInstruct](https://huggingface.co/datasets/nvidia/OpenCodeInstruct) | yaklaşık 5 milyon örnek | Testli küçük program bileşeni seçimi | P1; başarı etiketi ve bağımsız test gerekli |
| [CodeNet](https://github.com/IBM/Project_CodeNet) | ~14 milyon örnek; 55+ dil, yaklaşık 4 bin problem | Algoritma sınıflandırması, çok dilli deterministik bileşen kataloğu | P1; doğru/yanlış submission ayrımı |
| [CodeSearchNet](https://huggingface.co/datasets/code-search-net/code_search_net) | makalede ~6 milyon fonksiyon, ~2 milyon dokümantasyon eşli | Yerel sembol/API örneği araması, hedeflenen kısa bağlam | P1; lisans ve heldout filtreleri |
| [AIDev](https://huggingface.co/datasets/hao-li/AIDev) | v5 7.685.281 PR; 961.168 repo; 2026-03-31 kesiti | İş türü, yaygın patch biçimi, tekrar eden hatalar, repository-local filtre | P1 metadata; PR = doğru çözüm değil |
| [OSAPRD](https://huggingface.co/datasets/OSAPRD/OSAPRD) | 4.910.698 PR | AIDev ile aynı upstream issue/PR kimliği üzerinden örtüşme; patch adayları | P1 metadata |
| [GitHub-Agentic-PR](https://huggingface.co/datasets/mabujadallah/GitHub-Agentic-PR-Dataset) | 1.959.649 PR; 422.618 sınıflandırılmış fix | Filtreleme ve negatif örnekler | P1; sınıflandırma test sonucu değil |
| [Nebius agent trajectories](https://huggingface.co/datasets/nebius/SWE-agent-trajectories) | 80.036 train satırı | Gereksiz test/read çağrıları ve işe yarayan kısa karar dizileri | P1; başarısız/başarılı ayrımı |
| [Open-SWE-Traces](https://huggingface.co/datasets/nvidia/Open-SWE-Traces) | v1.0 yaklaşık 207 bin hamdan 151 bin temizlenmiş iz; v2 farklı sürüm | Tool DAG ve tekrar deneme optimizasyonu | P1; v1/v2 birleştirmeden önce dedup |
| [SWE-ZERO-12M](https://huggingface.co/datasets/AlienKevin/SWE-ZERO-12M-trajectories) | 12.290.800 satır, ~111,06 milyar token; 36 GB HF görünümü | Çoklu izlerden kısa karar adayları | P2; execution-free, doğrudan otomasyon yasak |
| [AgentLogs](https://huggingface.co/datasets/risenlab/agentlogs) | ~636 bin oturum, ~364 bin görev, ~28,5 milyon tool çağrısı | Yalnız gizlilik korumalı agregatlarla çağrı israfı analizi | Metadata-only karantina; ham log güvenli değil |
| [The Stack v2](https://huggingface.co/datasets/bigcode/the-stack-v2) | 3 milyar üzeri dosya kimliği, 600+ dil | Provenance, lisans ve kod kimliği araması | Gated metadata; tam içeriğe erişilmedi |
| [Software Heritage](https://www.softwareheritage.org/2019/06/06/announcing-the-software-heritage-graph-dataset/) | İçerik adresli dedup Merkle DAG | Commit/path/blob kimliği, kaynak tekrarını elimine etme | P1 metadata ve mimari referans |

Büyük sayılar birbirine eklenmez. Trace bir issue ile aynı birim değildir; bir PR birçok iz/commit barındırır; türetilmiş sentetik görev aynı kaynak patch ailesini paylaşabilir. 3 milyar source-file ID gerçek kod metni sayımı veya çalıştırılabilir çözüm sayısı değildir.

## Çözüm tekrar kullanım motoru (araştırma tasarımı)

NSE'nin dış modele hiç gitmeden bitirebileceği görevler, **aynı ve geçerli çözümün** yeniden uygulanabildiği işlerdir. Uygun olmayan veya bilinmeyen görevlerde fallback gerekir; token azaltımı kaliteyi düşürerek elde edilmemeli.

1. **Solution record:** upstream repository + commit + canonical path, issue/intent, base blob hash, AST/symbol precondition, dependency/toolchain/OS version constraint, local artifact digest, edit transform, postcondition, expected tests, F2P/P2P sonuçları, license/SPDX, capability manifest, approval state, provenance ve expiry.
2. **Discovery**: hedef repository semantiğini ve sürümünü, AST imzasını, issue tipini ve bağımlılık grafiğini offline arama; belge snippet yerine gerekli symbol/test bağlamı.
3. **Applicability**: kayıtlı çözümün hedef repo/sürüm, lisans, file hash, AST eşleşmesi, kullanıcı yetkisi ve sandbox kısıtını doğrula; negatif cache anahtarına aynı koşulları ekle.
4. **Execution**: yalnızca onaylı yerel transformu geçici çalışma alanına uygula; network/secrets kapalı, bounded resource izin listesi; dışarıdan alınan script/trace doğrudan çalıştırılmaz.
5. **Verification**: önkoşullar, lint/type/static analiz, F2P, P2P, bağımsız property/regression/adversarial testler, ayrı güvenlik kuralı. Herhangi biri başarısız veya UNKNOWN ise otomatik commit/reuse yok.
6. **Fallback**: cache-miss veya geçersiz çözüm durumda minimal bağlamla model kullan; başarısızlık kanıtını daha sonra yalnız güvenilir, sanitizasyon uygulanmış ve sürümle bağlı kayıt olarak sakla.

### Etki ayrımı

- **Input**: yerel kod/symbol/issue-to-fix retrieval, sadece hedeflenen test ve API şemaları; ham corpus prompt'a taşınmaz.
- **Output**: parametrik kod transformu veya denetlenmiş küçük bileşen kullanarak tekrarlanan kod üretimine gerek kalmaması.
- **Reasoning**: görev tipini sınıflandırıp eski başarısız denemeleri ve precondition'ları deterministik değerlendirmek.
- **Model çağrısı**: yalnız doğrulanmış yerel patch/recipe başarılı ise model olmadan tamamlanabilir. Yeni sorun için LLM başarısı garanti edilmez.
- **Storage**: objektif content dedup arşiv disk boyutunu etkiler, token azalmasını doğrudan kanıtlamaz.

## Birleştirme ve contamination kapıları

- RAW arşiv çekmek yerine metadata kimliği: `(upstream forge repo id, canonical commit SHA, path, blob digest)`; patch için parent commit, normalize diff/AST edit fingerprint ve issue/PR kimliği, trace için task id, model, harness, action digest.
- Aynı issue'ya ait farklı model izleri, tokenized/original kopyalar, filtered/reward1 subset'ler, toolchain varyantları ve versiyonlar bir benzersiz görev değildir.
- Exact hash + provenance öncelikli, semantik yakınlık yalnız duplicate adayı; güvenlik veya sürüm farklı patch'leri yanlış birleştirme.
- Eval split: repo family, temporal cutoff, source task lineage, exact patch hash, near-duplicate family, karşılıklı dönüşüm ve benchmark kaynağı bazında ayrıştır. SWE-bench/Verified/Live/Pro, HumanEval/MBPP/EvalPlus/MultiPL-E ve diğer test oracle'ları retrieval ve solution cache dışında kalır.
- AIDev/OSAPRD/GitHub-Agentic-PR/GH Archive aynı public PR ekosistemini gözlemler. CodeReview ve CommitPack da aynı kod geçmişiyle çakışabilir. CoderForge verisi R2E-Gym, SWE-smith, SWE-rebench kaynaklıdır. SWE-Zero ve AgentTrove/Nemotron kaynak aileleri ayrıca kontrol edilir.
- Holdout'ta bulunan bir çözüme dayalı data-reuse başarı şişirmesi geçerli sayılmaz. Soğuk cache, izinli warm cache ve unseen task ayrı skorlanmalı.

## Güvenlik, lisans, gizlilik

Dataset düzeyindeki MIT/Apache/CC BY etiketi upstream commit/path lisansı, attribution ve yeniden dağıtım hakkını otomatik çözmez. Gated ve CC BY-NC veri metadata ilanı kullanım izni değildir. Lisans çözülmediyse **NO-GO** (metadata hariç). Stack Exchange resmî dump erişim koşulları özellikle kontrol edilmeli; bu dalga koşulları kabul edip veri çekmedi. AgentLogs gibi gerçek izlerde kullanıcı veri/secret/özel kaynak içeriği riski yüksektir. İndirme, storage, otomatik script ve prompt injection scan ayrı kapılardır.

İlk pilotta tamamı public, izinli, küçük testlenebilir repo seç. Saklanacak ham iz değil, sanitizasyon sonrası minimal yapısal recipe. Dış veriyle gelen komutlar, kişisel içerik, API anahtarı, ortam değişkeni, token ve dosya yolu gibi hassas alanlar depoya taşınmaz. Benchmark oracle kopyalanmaz.

## Ölçüm planı

Bir kod üretme/onarım işi için A: baseline model tooling; B: yerel targeted retrieval; C: verified solution cache + transformation; D: B+C; tüm varyantlarda aynı model, bağlam izinleri, görevler, testler ve bağımsız güvenlik kriterleri. Yeni görev, bilinen task family ve izinli tekrar görevleri ayrı tutulur. Her grup için external uncached input, cached input/read/write, output, reasoning (sağlayıcının gösterdiği kadarıyla), çağrı sayısı, başarılı görev başına external token ve API maliyeti, CPU/RAM/disk/latency, regression ve false-reuse oranı raporlanır. Başarılı görev sayısı 0 ise başarılı görev başı oran tanımsızdır; ölçülen F2P+P2P ve güvenlik gereksinimi düşürülerek elde edilen tasarruf kabul edilmez. Ölçüm **NOT_RUN**; ücretli API izin talep edilmedi.

## Dosya rehberi ve yeniden üretilebilirlik

- `DATA_REUSE_INVENTORY.json`: ayrıntılı 98 kayıt ve durum özeti.
- `DATA_REUSE_INVENTORY.csv`: filtrelenebilir özet.
- `DATA_REUSE_STATUS.json`: sayımlar ve durum.
- `HF_DATASET_METADATA.json`: 51 URL için sadece izinli metadata alanları (revision, lisans, gating, yayıncı split satır/byte sayısı, usedStorage); content yok.
- `HF_METADATA_COLLECTOR.py`: metadata-only, sınırlı eşzamanlılık/response boyutu, HTTP 403/429'da durdurma. Çalıştırılması arşiv indirmez.
- `SCREENED_SOURCES.tsv` ve `build_inventory.py`: kaynak ekranlama tablosu ve ayrıştırıcı; internet gerektirmeyen yeniden üretim.
- Metadata beyanlarını yeniden ölçmek için önce erişim koşulları kontrol edilir. İndirilebilir veri pinleri varsa HF revision SHA ile daha sonraki onaylı, sınırlı pilot hazırlanabilir. Bu dalga hiçbir gated koşulu kabul etmedi.

```bash
python research/token-efficiency-wave3/data-reuse/build_inventory.py
```

Tüm kaynaklar eksiksiz taranmadı. Yerel çözümlerin doğruluğu, kullanılabilir lisansı, eşsiz sayısı, gerçek test başarısı ve token/maliyet tasarrufları henüz **NOT_RUN/UNKNOWN**.
