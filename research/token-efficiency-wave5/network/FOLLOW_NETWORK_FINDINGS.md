# GitHub takip ağından token verimliliği keşfi

Kullanıcının verdiği on GitHub profili repolar, kamuya açık takipçi ve takip edilen bağlantıları, sınırlı yıldız kayıtları ve ilgili fork upstream’leri üzerinden incelendi. Kaynaklar üç kanıt seviyesine ayrıldı: repo metadata kaydı, README/doküman, sabit commit’te kaynak bölgesi. Kod veya skill çalıştırılmadı. Derin okuma amacıyla filtrelenen projeler, repo taramasında görülen bütün projelerden ayrı sayılır.

## Kullanıcının hatırladığı projeye en yakın yollar

| Başlangıç → yol | Neden güçlü | Tokonom kararı |
|---|---|---|
| B7Kompirine → muto-atlas | Yerel alan doğruluk verisi, FTS5/BM25, kaynak satırına dayalı kısa okuma, göreve göre tek dal/yaprak, kesintiden devam eden içerik etiketi cache’i. | Yerel bilgi kasası ve provenans sözleşmesi için P0. Oyun verisi, kaynak paketi ve çalıştırma lisansı ayrı. |
| B7Kompirine → yıldız → melihbozkurt10/rust-blender-mcp → aynı yazarın fivem-dev-plugin’i | İsteğe bağlı araç şeması. Yayımlanan makine çıktısında 247 araç/410.408 byte ile 10 araç/8.309 byte karşılaştırıldı. | Araç schema cohort’ları için P0. Bu byte farkı. Üretici token tahmincisi model ölçümü değildir. Yetkiyi ayrıca sınırla. |
| efesilaydin → yıldız → 1jehuang/jcode → aynı yazarın agentgrep’i | Görülmüş ve güncel bağlama göre yapısal kod araması, büyük MCP yanıtı bütçesi ve cache miss nedeni. | Tokonom targeted read ile örtüşmeyi ayır. Dosya sürümü ve görülmüş sembol deneyi için P0. |
| altaysimsek → takip → aligundogdu → symfony-hexagonal-skill | Proje türü ve sürümü lockfile’dan algılanarak uygun yönerge açılıyor. | Global skill enjeksiyonu yerine proje türüne bağlı seçici yükleme. Dosya lisansı ve tetikleyici yanlış-pozitifleri kontrol et. |
| altaysimsek → takip → yigitkonur → cli-repo-to-prompt | Yerel globs, ignore, uzantı ve derinlik sınırlarıyla repo bağlamını hazırlıyor. | Kapsam sınırı ve önizleme iyi örnek. Tüm seçili repoyu tek prompt’a koyma modeli Tokonom hedefli okuma yerine geçmez. |
| altaysimsek → takip → f → agentlytics | Farklı agent loglarını karşılaştırılabilir yerel telemetriye dönüştürüyor. | Token ledger için P0 ölçüm kaynağı. Sağlayıcı sayacı, karakter tahmini ve fiyat tahminini aynı veri olarak kullanma. |
| efesilaydin → takip → alptekinkekilli → codex-agentic-devteam | Rol bazlı model ve reasoning ayarları, kuyruk, usage recorder, gözetim. | Budget/ölçüm pilotu. Birçok agent’a bölme tek modelden daha az token garantisi vermez. |
| showhe-dev → fork → ysk424/marvelous-designer-mcp | İstemciyi gerçek tasarım aracının yerel API’sine bağlayan özel alan adaptörü. | Doğrudan yürütme fikri. Genel model kaynaklı kod yürütme arayüzü NSE adayına eklenmemeli. |
| altaysimsek → takip → boratanrikulu/agentsight → upstream eunomia-bpf/agentsight | Yerel agent profil ve token gözlemi, ölçüm yöntemi adayı. | Diagnostik referans. Hassas konuşma ve olay izini kaydetmek ayrıca yetki/gizlilik ister. |
| efesilaydin → takip → karpathy → nanochat | Tokenization, yerel model hazırlığı ve kapsamlı ölçüm örnekleri. | Yerel inference araştırması. Eğitim throughput’u Tokonom harici token tasarrufu değildir. |
| eylltopcu → takip → BaranDev → claude-code-launcher | Yerel sohbet arama ve devam ettirme. | Oturum kurtarma referansı. Provider devam zincirinin geçmiş girdi ücretini ayrıca ölç. |
| altaysimsek → takipçi → GormYa/claude-mem → özgün upstream thedotmack/claude-mem | Geçmiş konuşma işleme ve tekrar bağlam sunma. | Mevcut Tokonom hafıza ile çakışıyor. Ek özetleme modeli ve data sharing faturası hesaba katılmalı. |

Bu yollar kullanıcının geçmişinde hangi deponun açıldığını ispatlamaz. Geniş arşiv örneğindeki 516 GB → 80 GB sayılarının bu projelere ait olduğuna dair kanıt bulunmadı. Muto’nun yayıncı veri katmanı sayısı depoda bulunan çalıştırılabilir skill sayısı olarak yorumlanamaz.

## Ek kaynak bölgeleri

- yigitkonur/cli-repo-to-prompt, glob ve stat işlemleri [sabit kaynak](https://github.com/yigitkonur/cli-repo-to-prompt/blob/c05ea46cc3db86fc4eb886aa30a24a91524de4d6/src/core/scanner.ts#L11-L64). Sembole göre kalite ve gerçek token farkı ölçülmedi.
- aligundogdu/symfony-hexagonal-skill, SessionStart tetikleyicisi [sabit kaynak](https://github.com/aligundogdu/symfony-hexagonal-skill/blob/86af2eb7c07608dce2cc576f5dda8c6c98414ba4/hooks/hooks.json). Sürüm algılama ve içerik seçimi [kullanım belgesi](https://github.com/aligundogdu/symfony-hexagonal-skill/blob/86af2eb7c07608dce2cc576f5dda8c6c98414ba4/README.md#L28-L55).
- f/agentlytics, karakterten token tahminine düşen kod [sabit kaynak](https://github.com/f/agentlytics/blob/83c1ca176f7fa3c79e739aa66666b94c44faf409/cache.js#L1040-L1107). Cache ve model bazlı sayaç kaydı bulguları aynı dosyada. Tahminleri ölçüm verisinden ayır.
- Berkantcen/codex-productivity-starter, token ekonomisi görev dokümanı [sabit belge](https://github.com/Berkantcen/codex-productivity-starter/blob/23aa8c3a9dd4b0b69c92cc316a6d8fb31ba43b63/docs/token-efficiency.md). Yerel yürütücü veya token ölçümü değil.
- showhe-dev fork’unun özgün upstream’i, modelden gelen programı hedef tasarım aracına ileten yüzey [sabit kaynak](https://github.com/ysk424/marvelous-designer-mcp/blob/ebfffe080f11c18f3a8c4577d9a253faeecec1fa/src/marvelous_designer_mcp/server.py). Bilinen, türü ve etkisi sınırlı yerel fonksiyonlar daha uygun.
- [Doğrudan adayların daha derin kod bulguları](leads/DIRECT_CODE_LEADS.md) ve [yıldız/fork kaynakları](leads/STAR_AND_FORK_LEADS.md).

## Deney önceliği

1. Tokonom araç şemasının başlangıç ve çağrı başına maliyetini ayrı say. Sabit prefix altında araç listesini daraltmanın kazanımını yeni keşif çağrıları, activation gecikmesi ve cache miss ile birlikte ölç.
2. Kod aramasında aynı dosya, sembol ve revizyon bilgisi zaten görünmüşse pakete ekleme. Dosya değiştiğinde yeni bağlam gerektiğini doğrula. Gerekirse tam kaynak erişimi bırak.
3. Sürümle bağlı yerel alan verisi için Muto tarzı kesin sorguyu, kısa arama ve tam erişim katmanıyla karşılaştır. Tek indeks isabetini alt görev başarısı yerine sayma.
4. Önce gerçek Tokonom baseline kullanım alanlarını denetle. Eldeki mekanizma yeniyle aynı işi zaten yapıyorsa ilave kazanç sıfırdır.

Tarama yalnızca kamuya açık bağlantılarla çalıştı. Tam takip listeleri, kişi profili alanları veya ilgili olmayan hesapların repo dump’ı bu araştırma dalında yayımlanmaz. [Kapsam ve sayfalama](FOLLOW_NETWORK_STATUS.json).

## Üçüncü sayfada çıkan ek adaylar

- **altaysimsek → takip → yigitkonur → mcp-skills-as-context → özgün upstream o9-9.** İlk turda TSV metadata, ikinci turda seçilen beceri dosyasının tam metni. İncelenen fork, ağdan Playbooks araması ve GitHub kaynak içeriği alıyor. README’deki API token gerektirmeme ifadesi erişim credential’ına ilişkin. Model girdi talebi ve ücretli kullanım azalması ölçülmemiş. Maksimum 500 sonuç ve geniş içerik fetch’i NSE’de üst sınır/fallback kontrolü ister. Fork lisansı GitHub metadatasında null, özgün upstream bu okumada açılamadı. [Sabit tool yüzeyi](https://github.com/yigitkonur/mcp-skills-as-context/blob/476d557a29ddcc65da046210595faad9915d28d6/index.ts#L38-L138)
- **yigitkonur/example-mcp-stateful.** Devam ettirilebilir olay ve oturum ayrımı için örnek. Yeniden bağlanan istemcinin aynı sağlayıcı prompt’unu tekrar göndermediğini ve cache anahtarını koruduğunu ayrıca doğrula. SDK ön sürüm kullanıyor. [Sabit belge](https://github.com/yigitkonur/example-mcp-stateful/blob/90ee7306ee4e0de0c500c6275540d6589956bef8/README.md)
- **yigitkonur/codex-plugin-cc.** Üstten Claude→Codex delege ediyor. İncelenen fork bağlam ve araç çıktı üst sınırlarını artırıyor. İlave model harcaması ve limitleri gevşeten ayarlar nedeniyle NSE token küçültme bileşeni olarak önerilmez. [Sabit kapsam notu](https://github.com/yigitkonur/codex-plugin-cc/blob/0bffd380fb634761a022a8d48a26dd1b8967d39b/README.md#L7-L30)
- **standardgalactic/AgentIQ → NVIDIA/NeMo-Agent-Toolkit.** İç içe agent/tool token profili ve benchmark altlığı. Fork aynı upstream ailesidir ve yeni bağımsız yöntem sayılmaz. [Sabit belge](https://github.com/standardgalactic/AgentIQ/blob/bf0d390e825438a5a0359f1f26fec4ea0200d8b2/README.md)
