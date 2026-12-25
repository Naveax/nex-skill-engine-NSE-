# V9 için uygulama kaynakları

Paketin core kodu bu iş için yazılmıştır. Aşağıdakiler aday araç ve yöntem referanslarıdır. Projeye zaten uygun yerel üretici veya AST aracı varsa öncelik onda. Altı aracı da yükleme. Hangi aracın neden seçildiğini veya elendiğini yaz. Kurulum gerektirmeyen hazır işlevi kullan. Üçüncü taraf kodu alınırsa sabit revizyon, lisans, telif, değişiklik ve dağıtım şartlarını kaydet. Harici komut, çalışma zamanı yükleme veya güvenilmeyen şablon yürütme yok.

| Alan | Referanslar |
|---|---|
| İstemci, tip ve dokümantasyon | [OpenAPI Generator](https://github.com/OpenAPITools/openapi-generator), [Orval](https://orval.dev/) |
| Yerel tekrarlanabilir dosya şablonları | [Hygen](https://github.com/jondot/hygen), [Plop](https://plopjs.com/) |
| Mekanik ve kapsamı sınırlı düzenleme | [jscodeshift](https://github.com/meta/jscodeshift), [ts-morph](https://ts-morph.com/) |
| Önceki çözümlere göre denemeyi sınırlama | [EET](https://arxiv.org/abs/2601.05777) |
| Erken durmanın bağımsız kalite testi | [Done, But Still Working](https://arxiv.org/abs/2611.22901) |
| Önbellek dahil toplam maliyet | [Context Has a Price](https://arxiv.org/abs/2611.22238) |

## Entegrasyon sınırları

core/policy.mjs saf başlangıç mantığıdır. generate yalnız tanım döndüren bir modül üretir. Ağ erişimi yoktur. results girdisi güvenilir yerel adaptörden gelmeli. source alanı doğrulanmış çalışma kimliği için kısa bir yerel takma addır. Gerçek kaynak ve koşu bağını çağıran denetler. nextStep ve budget çıktıları tavsiyedir. Yetki veya bütçe sağlamaz. V8 onay ve kimlik kontrollerini atlama. Onay kaynağı model veya uzak istemci olamaz. Deneme sayısı, ekonomik eşik ve çıktı bütçesi proje testlerinde ölçülmeli. Literatürdeki sonuçları bu sistemde gözlenmiş kazanç olarak aktarma.
