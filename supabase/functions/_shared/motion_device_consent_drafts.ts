// DRAFTS, not in use: the device consent mail (motion_device_consent_copy.ts)
// in the twelve languages it does not have yet. No function imports this file;
// a parent in these languages still gets the English mail. They need a native
// and a legal reading before they move into `deviceCopy`.
// Same meaning, paragraphs and placeholders ({link}, {expiresAt}) as English.

export const deviceConsentDrafts: Record<
  string,
  { subject: string; text: string }
> = {
  "es-419": {
    subject: "Aprueba que tu hijo o hija use las apps de Yula Lab",
    text:
      "Hola:\n\nUn niño o una niña ingresó tu correo electrónico en una app de Yula Lab y pidió tu aprobación para usar las apps de Yula Lab. No se configura nada hasta que lo apruebes.\n\nLo que guardamos: no guardamos tu correo electrónico en forma legible y, una vez que decidas, borramos también el código (hash) derivado de él. Si apruebas, guardamos una aprobación de un solo uso vinculada al dispositivo del niño o la niña durante un máximo de 30 días, hasta que termine el registro. Para esta solicitud no recopilamos el nombre, el correo electrónico ni la fecha de nacimiento del niño o la niña.\n\nAprueba o rechaza aquí (el enlace funciona hasta el {expiresAt}):\n{link}\n\nSi rechazas, la solicitud se cierra y no se crea nada. Si no esperabas este correo, puedes ignorarlo: una solicitud sin respuesta se elimina después de 30 días.\n\nYula Lab · support@yulalab.com",
  },
  "pt-BR": {
    subject: "Aprove o uso dos apps da Yula Lab pelo seu filho ou filha",
    text:
      "Olá,\n\nO seu endereço de e-mail foi informado por uma criança em um app da Yula Lab, e ela pediu a sua aprovação para usar os apps da Yula Lab. Nada é configurado até você aprovar.\n\nO que guardamos: não guardamos o seu e-mail em formato legível e, quando você decide, apagamos também o código (hash) gerado a partir dele. Se você aprovar, guardamos uma aprovação de uso único vinculada ao dispositivo da criança por até 30 dias, até o cadastro ser concluído. Para este pedido, não coletamos o nome, o e-mail nem a data de nascimento da criança.\n\nAprove ou recuse aqui (o link vale até {expiresAt}):\n{link}\n\nSe você recusar, o pedido é encerrado e nada é criado. Se não esperava este e-mail, pode ignorá-lo: um pedido sem resposta é excluído após 30 dias.\n\nYula Lab · support@yulalab.com",
  },
  de: {
    subject: "Bitte stimme der Nutzung der Yula Lab-Apps durch dein Kind zu",
    text:
      "Hallo,\n\nein Kind hat in einer Yula Lab-App deine E-Mail-Adresse eingegeben und bittet um deine Zustimmung zur Nutzung der Yula Lab-Apps. Bis du zustimmst, wird nichts eingerichtet.\n\nWas wir speichern: Deine E-Mail-Adresse speichern wir nicht in lesbarer Form, und sobald du entschieden hast, löschen wir auch den daraus berechneten Prüfwert (Hash). Wenn du zustimmst, speichern wir eine einmalig verwendbare, an das Gerät des Kindes gebundene Zustimmung, bis die Registrierung abgeschlossen ist, höchstens aber 30 Tage lang. Name, E-Mail-Adresse und Geburtsdatum des Kindes erheben wir für diese Anfrage nicht.\n\nHier zustimmen oder ablehnen (der Link gilt bis {expiresAt}):\n{link}\n\nWenn du ablehnst, wird die Anfrage geschlossen und nichts angelegt. Wenn du diese E-Mail nicht erwartet hast, kannst du sie ignorieren: Eine unbeantwortete Anfrage wird nach 30 Tagen gelöscht.\n\nYula Lab · support@yulalab.com",
  },
  fr: {
    subject: "Approuve l’utilisation des apps Yula Lab par ton enfant",
    text:
      "Bonjour,\n\nUn enfant a saisi ton adresse e-mail dans une app Yula Lab et demande ton accord pour utiliser les apps Yula Lab. Rien n’est mis en place tant que tu n’as pas donné ton accord.\n\nCe que nous conservons : nous ne conservons pas ton adresse e-mail sous forme lisible et, dès que tu as décidé, nous supprimons aussi le code (hash) calculé à partir de celle-ci. Si tu approuves, nous conservons un accord à usage unique lié à l’appareil de l’enfant pendant 30 jours au maximum, jusqu’à la fin de l’inscription. Pour cette demande, nous ne recueillons ni le nom, ni l’adresse e-mail, ni la date de naissance de l’enfant.\n\nApprouve ou refuse ici (lien valable jusqu’au {expiresAt}) :\n{link}\n\nSi tu refuses, la demande est close et rien n’est créé. Si tu n’attendais pas cet e-mail, tu peux l’ignorer : une demande sans réponse est supprimée après 30 jours.\n\nYula Lab · support@yulalab.com",
  },
  ja: {
    subject: "お子さまのYula Labアプリ利用の承認のお願い",
    text:
      "こんにちは。\n\nあるお子さまがYula Labのアプリであなたのメールアドレスを入力し、Yula Labのアプリを利用するための承認を求めています。あなたが承認するまで、何も設定されません。\n\n保存する情報：あなたのメールアドレスを読み取れる形で保存することはありません。あなたが承認または拒否を決めた時点で、アドレスから計算した照合用の値（ハッシュ）も削除します。承認した場合は、登録が完了するまで最長30日間、お子さまの端末に結び付いた1回限りの承認を保存します。このリクエストのために、お子さまの名前、メールアドレス、生年月日を収集することはありません。\n\nこちらから承認または拒否してください（リンクの有効期限：{expiresAt}）：\n{link}\n\n拒否した場合、リクエストは終了し、何も作成されません。心当たりがない場合はこのメールを無視してください。回答のないリクエストは30日後に削除されます。\n\nYula Lab · support@yulalab.com",
  },
  ar: {
    subject: "وافِق على استخدام ابنك أو ابنتك لتطبيقات Yula Lab",
    text:
      "مرحبًا،\n\nأدخل أحد الأطفال عنوان بريدك الإلكتروني في أحد تطبيقات Yula Lab وطلب موافقتك على استخدام تطبيقات Yula Lab. لن يتم إعداد أي شيء حتى توافق.\n\nما نحتفظ به: لا نخزّن عنوان بريدك الإلكتروني بصيغة مقروءة، وبعد أن تتخذ قرارك نحذف أيضًا الرمز (hash) المشتق منه. إذا وافقت، نحتفظ بموافقة تُستخدم مرة واحدة ومرتبطة بجهاز الطفل لمدة تصل إلى 30 يومًا، حتى يكتمل التسجيل. لا نجمع اسم الطفل ولا عنوان بريده الإلكتروني ولا تاريخ ميلاده من أجل هذا الطلب.\n\nوافِق أو ارفض من هنا (الرابط صالح حتى {expiresAt}):\n{link}\n\nإذا رفضت، يُغلق الطلب ولا يُنشأ أي شيء. إذا لم تكن تتوقع هذه الرسالة، يمكنك تجاهلها: إذا لم يُرَدّ على الطلب، فسيُحذف بعد 30 يومًا.\n\nYula Lab · support@yulalab.com",
  },
  it: {
    subject:
      "Approva l'uso delle app Yula Lab da parte di tuo figlio o tua figlia",
    text:
      "Ciao,\n\nun bambino o una bambina ha inserito il tuo indirizzo email in un'app Yula Lab e ha chiesto la tua approvazione per usare le app Yula Lab. Non viene configurato nulla finché non approvi.\n\nCosa conserviamo: non conserviamo il tuo indirizzo email in forma leggibile e, una volta che avrai deciso, eliminiamo anche il codice (hash) ricavato da esso. Se approvi, conserviamo un'approvazione utilizzabile una sola volta, legata al dispositivo del bambino o della bambina, per un massimo di 30 giorni, fino al completamento della registrazione. Per questa richiesta non raccogliamo il nome, l'indirizzo email o la data di nascita del bambino o della bambina.\n\nApprova o rifiuta qui (il link è valido fino al {expiresAt}):\n{link}\n\nSe rifiuti, la richiesta viene chiusa e non viene creato nulla. Se non aspettavi questa email, puoi ignorarla: una richiesta senza risposta viene eliminata dopo 30 giorni.\n\nYula Lab · support@yulalab.com",
  },
  ko: {
    subject: "자녀의 Yula Lab 앱 사용을 승인해 주세요",
    text:
      "안녕하세요.\n\n한 어린이가 Yula Lab 앱에 귀하의 이메일 주소를 입력하고 Yula Lab 앱 사용에 대한 승인을 요청했습니다. 승인하시기 전에는 아무것도 설정되지 않습니다.\n\n보관하는 정보: 귀하의 이메일 주소를 읽을 수 있는 형태로 저장하지 않으며, 결정하시면 주소에서 계산한 값(해시)도 삭제합니다. 승인하시면 가입이 완료될 때까지 최대 30일 동안 어린이의 기기에 연결된 일회용 승인을 보관합니다. 이 요청을 위해 어린이의 이름, 이메일 주소, 생년월일을 수집하지 않습니다.\n\n여기에서 승인하거나 거절하세요(링크 유효 기한: {expiresAt}):\n{link}\n\n거절하면 요청이 종료되고 아무것도 생성되지 않습니다. 예상하지 못한 메일이라면 무시하셔도 됩니다. 응답하지 않은 요청은 30일 후 삭제됩니다.\n\nYula Lab · support@yulalab.com",
  },
  id: {
    subject: "Setujui penggunaan aplikasi Yula Lab oleh anak Anda",
    text:
      "Halo,\n\nSeorang anak memasukkan alamat email Anda di aplikasi Yula Lab dan meminta persetujuan Anda untuk menggunakan aplikasi Yula Lab. Tidak ada yang disiapkan sebelum Anda menyetujuinya.\n\nYang kami simpan: kami tidak menyimpan alamat email Anda dalam bentuk yang dapat dibaca, dan setelah Anda memutuskan, kami juga menghapus kode (hash) yang dihitung dari alamat itu. Jika Anda menyetujui, kami menyimpan persetujuan sekali pakai yang terikat pada perangkat anak hingga 30 hari, sampai pendaftaran selesai. Untuk permintaan ini, kami tidak mengumpulkan nama, alamat email, atau tanggal lahir anak.\n\nSetujui atau tolak di sini (tautan berlaku hingga {expiresAt}):\n{link}\n\nJika Anda menolak, permintaan ditutup dan tidak ada yang dibuat. Jika Anda tidak mengharapkan email ini, abaikan saja: permintaan yang tidak dijawab dihapus setelah 30 hari.\n\nYula Lab · support@yulalab.com",
  },
  pl: {
    subject:
      "Wyraź zgodę na korzystanie z aplikacji Yula Lab przez Twoje dziecko",
    text:
      "Dzień dobry,\n\nDziecko wpisało Twój adres e-mail w aplikacji Yula Lab i prosi o Twoją zgodę na korzystanie z aplikacji Yula Lab. Dopóki nie wyrazisz zgody, nic nie zostanie skonfigurowane.\n\nCo przechowujemy: nie przechowujemy Twojego adresu e-mail w czytelnej postaci, a gdy podejmiesz decyzję, usuwamy też obliczony z niego kod (hash). Jeśli wyrazisz zgodę, będziemy przechowywać jednorazową zgodę powiązaną z urządzeniem dziecka przez maksymalnie 30 dni, do czasu ukończenia rejestracji. Na potrzeby tej prośby nie zbieramy imienia i nazwiska, adresu e-mail ani daty urodzenia dziecka.\n\nZatwierdź lub odrzuć tutaj (link jest ważny do {expiresAt}):\n{link}\n\nJeśli odrzucisz, prośba zostanie zamknięta i nic nie zostanie utworzone. Jeśli nie spodziewasz się tej wiadomości, możesz ją zignorować: prośba bez odpowiedzi zostanie usunięta po 30 dniach.\n\nYula Lab · support@yulalab.com",
  },
  hi: {
    subject: "अपने बच्चे को Yula Lab के ऐप इस्तेमाल करने की स्वीकृति दें",
    text:
      "नमस्ते,\n\nएक बच्चे ने Yula Lab के एक ऐप में आपका ईमेल पता दर्ज किया है और Yula Lab के ऐप इस्तेमाल करने के लिए आपकी स्वीकृति माँगी है। आपकी स्वीकृति मिलने तक कुछ भी सेट अप नहीं किया जाता।\n\nहम क्या रखते हैं: हम आपका ईमेल पता पढ़े जा सकने वाले रूप में नहीं रखते, और आपके निर्णय लेते ही उस पते से बनाया गया कोड (हैश) भी हटा देते हैं। अगर आप स्वीकृति देते हैं, तो हम बच्चे के डिवाइस से जुड़ी, एक बार इस्तेमाल होने वाली स्वीकृति को साइन-अप पूरा होने तक, ज़्यादा से ज़्यादा 30 दिन रखते हैं। इस अनुरोध के लिए हम बच्चे का नाम, ईमेल पता या जन्मतिथि इकट्ठा नहीं करते।\n\nयहाँ स्वीकृति दें या अस्वीकार करें (लिंक {expiresAt} तक मान्य है):\n{link}\n\nअस्वीकार करने पर अनुरोध बंद हो जाता है और कुछ भी नहीं बनाया जाता। अगर आपको इस ईमेल की उम्मीद नहीं थी, तो इसे अनदेखा करें: जिस अनुरोध का जवाब नहीं दिया जाता, वह 30 दिन बाद मिटा दिया जाता है।\n\nYula Lab · support@yulalab.com",
  },
  "zh-Hans": {
    subject: "请批准你的孩子使用 Yula Lab 的应用",
    text:
      "你好：\n\n一名儿童在 Yula Lab 的应用中填写了你的电子邮件地址，请求你批准其使用 Yula Lab 的应用。在你批准之前，不会进行任何设置。\n\n我们保存的信息：我们不会以可读形式保存你的电子邮件地址；在你作出决定后，我们也会删除由该地址计算出的哈希值。如果你批准，我们会保存一份与孩子设备绑定的一次性批准记录，直到注册完成，最长 30 天。我们不会为此请求收集孩子的姓名、电子邮件地址或出生日期。\n\n请在此批准或拒绝（链接有效期至 {expiresAt}）：\n{link}\n\n如果你拒绝，该请求将被关闭，不会创建任何内容。如果你没有预期收到此邮件，可以忽略：未答复的请求将在 30 天后删除。\n\nYula Lab · support@yulalab.com",
  },
};
