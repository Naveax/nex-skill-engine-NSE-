# Girdi değiştiğinde yalnız gerekli işi tekrarlama

## Yeni araştırma yönleri

**1. Revizyon tabanlı yeniden hesaplama.** Salsa eşit değer ve uygun dayanıklılık koşullarında eski değişim revizyonunu korur. Yeni repo revizyonu her bilgi parçasını otomatik geçersiz kılmak zorunda kalmaz. Kaynağı modele gönderme kararı ise yalnızca eşdeğer olduğu gerçekten kanıtlanan sonuçlar için etkilenmelidir. Döngü, eksik kaynak veya çakışan yazma durumunda daha geniş doğrulama gerekir. [Salsa](https://salsa-rs.github.io/salsa/)

**2. Etkilenen test, dosya ve sembol grafiği.** Nx, değişikliklerden dokunulan projeleri bulup grafiği ters çevirir. Kod okuma ve test seçimi aynı grafik üzerinde çalışabilir. Dinamik import, test fixture’ı, şema, env ve derleyici sürümü gibi görünmeyen girdiler için genişletilmiş bağımlılık veya tam test kapısı tutulur. Test seçimi önerisi dosya değişikliğinin kalitesini kendi başına kanıtlamaz. [Nx Affected](https://nx.dev/docs/features/ci-features/affected)

**3. Kayıt ölçeğinde gerekli alan ve satır.** Parquet istatistiği ve indeksler, güvenli koşullarda daha açılmadan uygun olmayan satır gruplarını dışarıda bırakabilir. SQL projeksiyonu modele gidecek alanları tanımlar. Bu işlem iki etki üretir. Sorgu disk işini azaltabilir. Model yolu, küçük ve eksiksiz bir sonucu kullanırsa harici input da azalabilir. Evidence satırındaki git revizyonu, lisans statüsü ve sonuç kaynağı korunmalıdır. [DuckDB Parquet](https://duckdb.org/docs/data/parquet), [Parquet Page Index](https://parquet.apache.org/docs/file-format/pageindex/)

**4. Başarısızlık turlarını doğrulamayla kapatma.** Birçok döngünün nedeni modelin same-error tekrar denemesi veya eksik test sinyalidir. Önce derleyici ve test orkestratöründen yapılandırılmış hata sınıfı al. Aynı girdi ve aynı hata parmak izinin tekrarında Tokonom’un retry guard özelliği devrede kalır. Bağlamı genişletme veya insana yükseltme seçeneği, negatif cache durumuyla açık ayrılır. Stryker ve Defects4J doğrulamanın yetkinliğini değerlendirmek için kaynak sağlar. [Stryker](https://stryker-mutator.io/docs/), [Defects4J](https://github.com/rjust/defects4j)

**5. Değişiklik akışı ve bellek sınırı.** Differential Dataflow güncelleme kümesini zaman ilerleme işaretleriyle işler. Datafrog, sorted relation üzerinde sabit ve yeni tuple’ların birleştirilmesine örnek. NSE için ilk adım SQLite ters indeks ve atomik snapshot değerlendirmesidir. Retraction, restart ve pencere sınırları ölçülmeden büyük streaming altyapısı kararını ertele. [Differential Dataflow](https://timelydataflow.github.io/differential-dataflow/), [Datafrog](https://github.com/rust-lang/datafrog)

**6. Watcher imleci ve tutarsızlığın onarımı.** Watchman clock örneğinde başka kök veya eski/uyuşmayan nesil, yeni veri toplama davranışına yol açar. NSE’de süreç yeniden başlatılırsa, watcher overflow olursa veya path identity değişirse eski cache sonucu yeniden kullanımdan çıkar. Kaynak durumunu dar model çağrısıyla tahmin etmeye çalışmadan yerel yeniden tarama gerekir. [Sabit kaynak](https://github.com/facebook/watchman/blob/db4f1ef9ede33f7f1ef95ce7c7a8564356fd32f6/watchman/Clock.cpp#L131-L185)

## Yerel deney sonucu

4.096 dosya, 50.000 sentetik test ve açıklanan 200.000 bağımlılık kenarı üretildi. Bir, dört ve 32 dosya değiştiren 45 sorgunun tamamında ters indeks tam taramayla aynı test kimliklerini verdi. Tek dosya değişiminde medyan aday sayısı 51, dört dosyada 193, 32 dosyada 1.562 oldu.

[Ham ölçüm](SELECTION_RESULT.json) bu Linux/Python koşusunda indeks oluşturma ve sorgu P50 değerlerini içeriyor. Çalışma tek süreç, sabit sorgu sırası, sıcak bellek ve tam bilinen doğrudan bağımlılık grafiğiyle sınırlı. Test çalıştırma, gerçek dependency coverage, uçtan uca latency ve harici model tokenı ölçülmedi. Üretim kullanımı için transitive, dinamik, izlenemeyen ve silinmiş bağımlılık durumlarında baseline’a dönüş zorunlu.

[Kaynak tablosu](INCREMENTAL_SOURCES.tsv) ve [bileşen indeksi](INCREMENTAL_DONORS.json) kullanım sınırlarını kaydeder.
