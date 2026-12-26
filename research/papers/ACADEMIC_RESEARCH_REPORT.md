# A04 — Akademik kanıt değerlendirmesi (checkpoint 2026-12-26)

**Durum: PARTIAL.** 32 tekil arXiv kimliğiyle ilişkilendirilmiş çalışmanın kaydı vardır. Makale özeti ya da seçilmiş tam metin bölümleri kaynak üzerinden okundu. Bu sayı yeniden üretilen deney veya kaynak-kod incelemesi sayısı değildir. Reproducibility matrix bütün deneyleri NOT_RUN olarak kayıt altına alır; eksik commit/model/dataset bilgisi null veya açıklamalıdır. Kaynak kullanımı için README yerine öncelikle makale/bölüm/tablo belirtilmiştir. Ayrıntı: `PAPER_INVENTORY.json`.

## Önceliklendirme ve kanıt

| Aday | NSE hipotezi | Kanıt ve kısıt |
|---|---|---|
| SkillReducer (P01) | Açıklama küçültme, core/reference ayrımı, eşdeğer routing testi | [§V](https://arxiv.org/abs/2603.29919): 600 skill; body %39 ortalama azalma, 48% description. 429 açıklama önce üretildiği için ilk değer ham eksik açıklamalarla kıyas değildir. 26.8% en iyi durumda uçtan uca input, %1.7 ortalama output artışı. Kalite skoru .722→.742 (göreli yaklaşık %2.8, doğrudan görev başarı oranı değil). Yaklaşık 20–40 LLM çağrısı/skill, 600 skill için makalenin tahmini 14–18 USD. 198 wild örnekte yalnızca 148 faithfulness geçti; hiçbir zaman doğrulanmamış derlemeyi aktif etme. |
| SkillsBench (P02) | Kürasyon ve deterministik verifier | [Abstract, Appendix H](https://arxiv.org/abs/2602.12670): curate +16.2pp ortalama pass, SWE +4.5pp; 16/84 görevde negatif delta. 86 ana görev, bazı analizler 84, 7,308 trajectory abstract / 7,294 appendix failure analysis; sürüm/popülasyon farkını saklama. |
| AgentSkillOS (P03) | Capability tree, DAG composition | [§3.2, §4](https://arxiv.org/abs/2603.02176): 30 görev; 200/1K/200K skill ölçeği; LLM hakemi ve Bradley–Terry göreli skoru, bağımsız SWE doğruluğu veya token/maliyet ölçümü değildir. Full pool vs retrieval vs oracle ablation. |
| SkillCenter (P04) | Kaynak izi ve offline FTS5 bundle | [§2.1, App F](https://arxiv.org/abs/2607.07676): 216,938 raporlanmış giriş; 114,565 pipeline, 90,984 SkillMD ve 11,389 ClawHub. Son iki koleksiyon SkillGate'i atlıyor. Eski web sayfası 125,114 bildirdi. Corpus indirilip SQL sayılmadı. |
| Voyager / SkillWeaver (P05/P06) | Doğrulanabilir yeniden kullanılabilir fonksiyon | Minecraft ve web ortamı deneyleri compositional skill fikrini destekliyor; kod projelerine doğrudan başarı oranı aktarılmamalı. |
| LLMLingua ailesi (P07–P09) | Yerel ve opsiyonel metin sıkıştırma | Task-specific up-to oranları, kod invariants-fidelity ayrı test; modeller input gereksinimini, reasoning veya output'u garanti etmez. |
| Agentless (P13) | Deterministik kontrol grafiği | ArXiv abstract 32% / 96 düzeltme / $0.70 SWE-bench Lite tarihsel çalışması. Fixed pipeline LLM çağrılarını tamamen yok etmez. |
| Complexity Trap (P24) | Ucuz observation mask baseline | [Tam metin](https://arxiv.org/abs/2508.21433) örneğinde Qwen2.5-Coder maliyet -52%, solve rate farkı +2.6% (makale ifadesi). Model sürümü ve cache ayrı test. |
| AttnCompress (P25) | Değişen önem dereceleri ile geri getirilebilir history | [Tablo 1](https://arxiv.org/abs/2609.08318) ortalama full→compressed input 1118.16K→644.66K, toplam maliyet 0.1189→0.0949 USD, pass 55.17→53.17%. Regresyon mevcut; Qwen3-Coder-30B tekil maliyet .0546→.0551 artıyor. Bu deney, en küçük token sayısının her zaman en iyi ekonomi olmadığını gösterir. |
| RouteLLM / FrugalGPT (P22/P23) | Router/cascade | Düşük fiyat modeli maliyet tasarrufu sağlayabilirken logical token ve retry artabilir. Üretim eşiğini kendi işleriyle kalibre et. |
| PagedAttention/SGLang (P27/P28) | Inference verimi | KV/prefix paylaşımı, runtime throughput ve VRAM optimizasyonudur; harici API token hesabından bağımsız değerlendirilir. |
| AgentDojo/InjecAgent (P30/31) | Security regressions | 97 görev / 629 security case ve 1,054 case; yerel sahte araç adaptörleriyle etkilerin kontrolü. |

## SkillsBench ekonomik ayrımı (App H, Şubat 2026 fiyatları)

Yazarların ortalama trial verilerinden seçili örnek, K-token. Asıl fatura değildir, standard fiyat tahminidir. Yazarların veri eksikliği açıklaması Claude Code için özellikle önemlidir.

| Model | No skill K | Curated K | Standard estimated USD no→curated |
|---|---:|---:|---:|
| GPT-5.2 | 974 | 1099 | 1.85→2.07 |
| Gemini 3 Flash | 999 | 1087 | .54→.57 |
| Gemini 3 Pro | 507 | 476 | 1.13→1.06 |
| Claude Opus 4.6 | 1947 (input only) | 1448 (input only) | unknown |

Cache read ve cache creation input toplamı içinde sayılmıştır. Fiyat tablosu gerçek fiyatlandırma teklifimiz değildir. Sağlam sonuç: skill kullanımı bazen kaliteyi artırırken tokenı da artırır; tüm görev/başarılı görev başına gerçek token raporla.

## Endüstriyel çalışma: Code Mode / MCP

[Anthropic Engineering, 4 Nov 2025](https://www.anthropic.com/research/code-execution-with-mcp): örnek bir büyük veri transferinde 150,000→2,000 input/context token (~98.7% azalma) ifade edilmiştir. Bu tek örnek, bağımsız geniş SWE benchmark değil. Mekanizma: araç şemalarını isteğe bağlı yükleme, ara veriyi modelden geçirmeden yerelde typed API'lerle taşıma, kontrollü döngü ve aggregation. NSE'ye aktar: deterministik veri işlemi, minimum güvenli sonuç şeması, araç capability broker, timeout ve immutable execution evidence. Serbest kod üretimini privileged host üzerinde çalıştırma. İkincil benchmarklarda output artışı görülebileceğinden bütün iş yükü ölçümü gerekir.

## Örtüşme / önerilen deney sırası

1. Tokonom'un çalıştığı kanıtlı targeted read ve recipe mekanizmalarını baseline'a koy. Yeni kompakt skill yalnızca ilgili iş için seçildiğinde yararlı.
2. Deterministik sınıflandırıcı + hybrid lookup + prosedür manifestlerinden typed router; full skill description listesini her isteğe bind etme. AST/LSP ve RepoCoder/RepoGraph kavramlarını önce minimal arama ile kıyasla.
3. Progressive disclosure ve observation masking (kritik invariants/verifier referansları saklanarak); daha karmaşık yerel compressor ancak kazancı ölçülürse.
4. Executable skill admit: test, provenance, deterministic plan, permission allowlist ve geriye dönük doğrulanmış recipe. SkillWeaver/Voyager fikirleri; yeni problemler ayrıca fallback.
5. Offline compile amortizasyonu: günlük Tokonom ek **0.30 USD** bütçe tavanını aşacak hiçbir ücretli araştırma veya toplu compile yapılmadı. SkillReducer maliyet tahmini milyonlarca skill'e doğrudan ekstrapole edilemez.
6. Her deney için eşleşmiş başarı ve tam usage ledger. Procurement, cache indirimi ve local hesaplama ayrı.

## Platform kapsamı

- arXiv: 32 ilgili tekil kimlik; ilk tarama ve ana adaylarda seçili tam metin tabloları. Kapsam tamamlanmış değildir.
- OpenReview: [138K SKILL.md reuse araştırması](https://openreview.net/pdf/2cdc7efc5d27097ba5d6b4a0814f5d624c2b693b.pdf), anonim PDF keşfedildi; kimlik/record ve artifact doğrulanmadan makale sayısına eklenmedi.
- ACM: [LOGICODER DOI 10.1145/3849809](https://dl.acm.org/doi/10.1145/3849809) keşfedildi; agent karşılaştırması dar function-generation context'e bağlı, derin inceleme pending.
- IEEE Xplore: aramalar denendi; alınan örnek LSTM-MADDPG güvenlik simülasyon eğitimi NSE ile yeterli bağlantıda değil; ilgili çalışma doğrulaması PARTIAL.
- Google Scholar, Semantic Scholar, Papers with Code: site-specific web aramalarında destek/sayfa veya alakasız sonuçlar geldi, doğrulanmış kayıt elde edilmedi; doğrudan API/pagination erişimi yok, PARTIAL/BLOCKED ayrı olarak query log'da.
- Üniversiteler ve konferanslar: ICLR SWE-bench ve RepoGraph, NeurIPS Reflexion makale sayfası, Microsoft araştırma sayfası ve JetBrains araştırma repo kaynakları. Her laboratuvar/konferans kapsanmış değil.

Kaynak ve query log: `../discovery/academic_search_log.jsonl`; arama paging aracında görünmedi, kapsamın doygunluğu ölçülmedi. Araştırma ve benchmark ücretli çağrılarına izin verilmedi; gerçek deneyler NOT_RUN.
