// Fourteen-locale parental consent email. Placeholders: {link}, {expiresAt},
// {refusal}. What the mail says about a refusal follows what the function does
// with it (keepsRefusedAccount in motion-parental-consent): `kept` or `deleted`.
// Unsupported locales fall back to English, like the app catalog. Each text links
// the privacy page in its own language, as motion_legal_pages.dart does in the
// app: the site serves Turkish without a language in the path.

import { type NoticeMode, withConsentNotice } from "./motion_consent_notice.ts";

type Mail = { subject: string; text: string };
type Copy = Mail & { refusal: { kept: string; deleted: string } };

const copy: Record<string, Copy> = {
  en: {
    subject: "Approve your teen's Yula Lab account",
    refusal: {
      kept:
        "If you decline, the account stays limited; this does not delete the account.",
      deleted: "If you decline, the account is deleted.",
    },
    text:
      "Hello,\n\nYour teen asked to create a Yula Lab account and named you as their parent or guardian. One Yula Lab account is shared by five Yula Lab apps (Ostinato, Choreia, JabLab, Gravita and Lissom). Because of their age and country, we need your approval before account features open.\n\nWhat we keep: their email address, the birth month and year they entered, their country and the display name they choose. Practice history stays on their device. We send teens no marketing and show them no personalised ads.\n\nApprove or decline here (the link works until {expiresAt}):\n{link}\n\n{refusal} If you did not expect this email, you can ignore it: an account that is not approved stays limited.\n\nThe teen may have bought a subscription through the store's family controls (e.g. Ask to Buy, Google Play parental approval). Neither declining nor deleting the account cancels it; you can manage it in the Apple or Google account. Details: https://yulalab.com/en/privacy/motion\n\nYula Lab · support@yulalab.com",
  },
  tr: {
    subject: "Çocuğunun Yula Lab hesabını onayla",
    refusal: {
      kept: "Reddedersen hesap kısıtlı kalır; hesap bununla silinmez.",
      deleted: "Reddedersen hesap silinir.",
    },
    text:
      "Merhaba,\n\nÇocuğun bir Yula Lab hesabı açmak istedi ve seni ebeveyni ya da vasisi olarak belirtti. Tek bir Yula Lab hesabı beş Yula Lab uygulamasında (Ostinato, Choreia, JabLab, Gravita ve Lissom) ortak kullanılır. Yaşı ve ülkesi nedeniyle hesap özellikleri açılmadan önce senin onayın gerekiyor.\n\nÇocuğunla ilgili sakladıklarımız: e-posta adresi, girdiği doğum ayı ve yılı, ülkesi ve seçtiği görünen ad. Pratik geçmişi cihazında kalır. Gençlere pazarlama iletisi göndermeyiz ve kişiselleştirilmiş reklam göstermeyiz.\n\nBuradan onayla veya reddet (bağlantı {expiresAt} tarihine kadar geçerli):\n{link}\n\n{refusal} Bu e-postayı beklemiyorsan yok sayabilirsin: onaylanmayan hesap kısıtlı kalır.\n\nGenç, mağazanın aile denetimleriyle (ör. Satın Almak İçin Sor, Google Play ebeveyn onayı) abonelik almış olabilir. Ne ret ne de hesabın silinmesi bu aboneliği iptal eder; aboneliği Apple veya Google hesabından yönetebilirsiniz. Ayrıntılar: https://yulalab.com/privacy/motion\n\nYula Lab · support@yulalab.com",
  },
  "es-419": {
    subject: "Aprueba la cuenta de Yula Lab de tu hijo o hija",
    refusal: {
      kept: "Si rechazas, la cuenta sigue limitada; esto no elimina la cuenta.",
      deleted: "Si rechazas, la cuenta se elimina.",
    },
    text:
      "Hola:\n\nTu hijo o hija pidió crear una cuenta de Yula Lab y te indicó como su madre, padre o tutor. Una sola cuenta de Yula Lab se comparte en cinco apps de Yula Lab (Ostinato, Choreia, JabLab, Gravita y Lissom). Por su edad y país, necesitamos tu aprobación antes de activar las funciones de la cuenta.\n\nLo que guardamos: su correo electrónico, el mes y año de nacimiento que ingresó, su país y el nombre visible que elija. El historial de práctica se queda en su dispositivo. No enviamos marketing a adolescentes ni les mostramos anuncios personalizados.\n\nAprueba o rechaza aquí (el enlace funciona hasta el {expiresAt}):\n{link}\n\n{refusal} Si no esperabas este correo, puedes ignorarlo: una cuenta sin aprobar sigue limitada.\n\nEs posible que tu hijo o hija haya comprado una suscripción con los controles familiares de la tienda (por ejemplo, Ask to Buy de Apple o la aprobación parental de Google Play). Ni rechazar ni eliminar la cuenta la cancela; puedes administrarla en la cuenta de Apple o Google. Detalles: https://yulalab.com/es-419/privacy/motion\n\nYula Lab · support@yulalab.com",
  },
  "pt-BR": {
    subject: "Aprove a conta Yula Lab do seu filho ou filha",
    refusal: {
      kept:
        "Se você recusar, a conta continua limitada; isso não exclui a conta.",
      deleted: "Se você recusar, a conta será excluída.",
    },
    text:
      "Olá,\n\nSeu filho ou filha pediu para criar uma conta Yula Lab e indicou você como responsável. Uma única conta Yula Lab é compartilhada por cinco apps da Yula Lab (Ostinato, Choreia, JabLab, Gravita e Lissom). Por causa da idade e do país, precisamos da sua aprovação antes de liberar os recursos da conta.\n\nO que guardamos do seu filho ou filha: o e-mail, o mês e o ano de nascimento informados, o país e o nome de exibição escolhido. O histórico de prática fica no dispositivo. Não enviamos marketing para adolescentes nem mostramos anúncios personalizados.\n\nAprove ou recuse aqui (o link vale até {expiresAt}):\n{link}\n\n{refusal} Se não esperava este e-mail, pode ignorá-lo: uma conta não aprovada continua limitada.\n\nSeu filho ou filha pode ter comprado uma assinatura pelos controles familiares da loja (por exemplo, Pedir para Comprar da Apple ou a aprovação parental do Google Play). Nem recusar nem excluir a conta cancela a assinatura; você pode gerenciá-la na conta Apple ou Google. Detalhes: https://yulalab.com/pt-BR/privacy/motion\n\nYula Lab · support@yulalab.com",
  },
  de: {
    subject: "Bitte stimme dem Yula Lab-Konto deines Kindes zu",
    refusal: {
      kept:
        "Wenn du ablehnst, bleibt das Konto eingeschränkt; gelöscht wird es dadurch nicht.",
      deleted: "Wenn du ablehnst, wird das Konto gelöscht.",
    },
    text:
      "Hallo,\n\ndein Kind möchte ein Yula Lab-Konto erstellen und hat dich als Elternteil oder erziehungsberechtigte Person angegeben. Ein Yula Lab-Konto wird in fünf Yula Lab-Apps (Ostinato, Choreia, JabLab, Gravita und Lissom) gemeinsam genutzt. Wegen des Alters und des Landes brauchen wir deine Zustimmung, bevor die Kontofunktionen freigeschaltet werden.\n\nWas wir speichern: die E-Mail-Adresse deines Kindes, den angegebenen Geburtsmonat und das Geburtsjahr, das Land und den gewählten Anzeigenamen deines Kindes. Der Übungsverlauf bleibt auf dem Gerät. Jugendlichen senden wir keine Werbung und zeigen keine personalisierten Anzeigen.\n\nHier zustimmen oder ablehnen (der Link gilt bis {expiresAt}):\n{link}\n\n{refusal} Wenn du diese E-Mail nicht erwartet hast, kannst du sie ignorieren: Ein Konto ohne deine Zustimmung bleibt eingeschränkt.\n\nDein Kind hat möglicherweise über die Familienfunktionen des Stores ein Abo abgeschlossen (z. B. Kaufanfrage bei Apple oder Elterngenehmigung bei Google Play). Weder das Ablehnen noch das Löschen des Kontos kündigt das Abo; du kannst es im Apple- oder Google-Konto verwalten. Details: https://yulalab.com/de/privacy/motion\n\nYula Lab · support@yulalab.com",
  },
  fr: {
    subject: "Approuve le compte Yula Lab de ton enfant",
    refusal: {
      kept:
        "Si tu refuses, le compte reste limité ; cela ne supprime pas le compte.",
      deleted: "Si tu refuses, le compte est supprimé.",
    },
    text:
      "Bonjour,\n\nTon enfant souhaite créer un compte Yula Lab et t’a indiqué comme parent ou tuteur. Un seul compte Yula Lab est partagé par cinq apps Yula Lab (Ostinato, Choreia, JabLab, Gravita et Lissom). En raison de son âge et de son pays, ton accord est nécessaire avant d’ouvrir les fonctions du compte.\n\nCe que nous conservons : son adresse e-mail, le mois et l’année de naissance indiqués, son pays et le nom affiché choisi. L’historique d’entraînement reste sur son appareil. Nous n’envoyons aucun marketing aux adolescents et ne leur montrons aucune publicité personnalisée.\n\nApprouve ou refuse ici (lien valable jusqu’au {expiresAt}) :\n{link}\n\n{refusal} Si tu n’attendais pas cet e-mail, tu peux l’ignorer : un compte non approuvé reste limité.\n\nTon enfant a peut-être souscrit un abonnement via le contrôle parental du store (par ex. Ask to Buy d’Apple ou l’approbation parentale de Google Play). Ni le refus ni la suppression du compte ne l’annule ; tu peux le gérer dans le compte Apple ou Google. Détails : https://yulalab.com/fr/privacy/motion\n\nYula Lab · support@yulalab.com",
  },
  ja: {
    subject: "お子さまのYula Labアカウントの承認のお願い",
    refusal: {
      kept:
        "拒否した場合、アカウントは制限されたままになります。拒否によってアカウントが削除されることはありません。",
      deleted: "拒否した場合、アカウントは削除されます。",
    },
    text:
      "こんにちは。\n\nお子さまがYula Labアカウントの作成を希望し、保護者としてあなたを指定しました。Yula Labアカウントは5つのYula Labアプリ（Ostinato、Choreia、JabLab、Gravita、Lissom）で共通して使われます。年齢と国の規定により、アカウント機能を有効にする前に保護者の承認が必要です。\n\n保存するお子さまの情報：メールアドレス、入力された生年月、国、選んだ表示名。練習履歴は端末内に保存されます。10代の利用者にはマーケティングを送らず、パーソナライズ広告も表示しません。\n\nこちらから承認または拒否してください（リンクの有効期限：{expiresAt}）：\n{link}\n\n{refusal}心当たりがない場合はこのメールを無視してください。承認されていないアカウントは制限されたままになります。\n\nお子さまがストアのファミリー機能（例：Appleの「承認と購入のリクエスト」、Google Playの保護者による承認）でサブスクリプションを購入している場合があります。拒否しても、アカウントを削除しても、サブスクリプションは解約されません。AppleまたはGoogleのアカウントで管理できます。詳細：https://yulalab.com/ja/privacy/motion\n\nYula Lab · support@yulalab.com",
  },
  ar: {
    subject: "وافِق على حساب Yula Lab لابنك أو ابنتك",
    refusal: {
      kept: "إذا رفضت، يبقى الحساب مقيّدًا؛ ولا يؤدي الرفض إلى حذف الحساب.",
      deleted: "إذا رفضت، يُحذف الحساب.",
    },
    text:
      "مرحبًا،\n\nطلب ابنك أو ابنتك إنشاء حساب Yula Lab وذكرك بصفتك وليّ الأمر أو الوصي. يُستخدم حساب Yula Lab واحد في خمسة تطبيقات من Yula Lab (Ostinato وChoreia وJabLab وGravita وLissom). بسبب العمر والبلد، نحتاج إلى موافقتك قبل تفعيل ميزات الحساب.\n\nما نحتفظ به عن ابنك أو ابنتك: عنوان البريد الإلكتروني، وشهر وسنة الميلاد المُدخلين، والبلد، واسم العرض المختار. يبقى سجل التمرين على الجهاز. لا نرسل أي تسويق للمراهقين ولا نعرض لهم إعلانات مخصّصة.\n\nوافِق أو ارفض من هنا (الرابط صالح حتى {expiresAt}):\n{link}\n\n{refusal} إذا لم تكن تتوقع هذه الرسالة، يمكنك تجاهلها: يبقى الحساب غير المُوافَق عليه مقيّدًا.\n\nربما اشترى ابنك أو ابنتك اشتراكًا عبر أدوات الرقابة العائلية في المتجر (مثل Ask to Buy من Apple أو موافقة الوالدين في Google Play). لا الرفض ولا حذف الحساب يلغي الاشتراك؛ يمكنك إدارته من حساب Apple أو Google. التفاصيل: https://yulalab.com/ar/privacy/motion\n\nYula Lab · support@yulalab.com",
  },
  it: {
    subject: "Approva l'account Yula Lab di tuo figlio o tua figlia",
    refusal: {
      kept:
        "Se rifiuti, l'account resta limitato; il rifiuto non elimina l'account.",
      deleted: "Se rifiuti, l'account viene eliminato.",
    },
    text:
      "Ciao,\n\ntuo figlio o tua figlia ha chiesto di creare un account Yula Lab e ti ha indicato come genitore o tutore. Un solo account Yula Lab è condiviso da cinque app Yula Lab (Ostinato, Choreia, JabLab, Gravita e Lissom). In base all'età e al paese, serve la tua approvazione prima di attivare le funzioni dell'account.\n\nCosa conserviamo: l'indirizzo email di tuo figlio o tua figlia, il mese e l'anno di nascita inseriti, il suo paese e il nome visualizzato scelto. La cronologia degli esercizi resta sul dispositivo. Non inviamo marketing agli adolescenti e non mostriamo loro pubblicità personalizzata.\n\nApprova o rifiuta qui (il link è valido fino al {expiresAt}):\n{link}\n\n{refusal} Se non aspettavi questa email, puoi ignorarla: un account non approvato resta limitato.\n\nTuo figlio o tua figlia potrebbe aver acquistato un abbonamento tramite i controlli familiari dello store (ad es. Chiedi di acquistare di Apple o l'approvazione dei genitori di Google Play). Né il rifiuto né l'eliminazione dell'account lo annullano; puoi gestirlo nell'account Apple o Google. Dettagli: https://yulalab.com/it/privacy/motion\n\nYula Lab · support@yulalab.com",
  },
  ko: {
    subject: "자녀의 Yula Lab 계정을 승인해 주세요",
    refusal: {
      kept:
        "거절하면 계정은 제한된 상태로 유지되며, 거절만으로 계정이 삭제되지는 않습니다.",
      deleted: "거절하면 계정이 삭제됩니다.",
    },
    text:
      "안녕하세요.\n\n자녀가 Yula Lab 계정을 만들고자 하며 보호자로 귀하를 지정했습니다. 하나의 Yula Lab 계정은 Yula Lab 앱 다섯 개(Ostinato, Choreia, JabLab, Gravita, Lissom)에서 함께 사용됩니다. 자녀의 나이와 국가 기준에 따라 계정 기능을 열기 전에 보호자의 승인이 필요합니다.\n\n보관하는 자녀의 정보: 이메일 주소, 입력한 출생 연월, 국가, 선택한 표시 이름. 연습 기록은 기기에 남습니다. 청소년에게는 마케팅을 보내지 않으며 맞춤형 광고도 표시하지 않습니다.\n\n여기에서 승인하거나 거절하세요(링크 유효 기한: {expiresAt}):\n{link}\n\n{refusal} 예상하지 못한 메일이라면 무시하셔도 됩니다. 승인되지 않은 계정은 제한된 상태로 유지됩니다.\n\n자녀가 스토어의 가족 관리 기능(예: Apple의 구입 요청, Google Play 보호자 승인)으로 구독을 구매했을 수 있습니다. 거절하거나 계정을 삭제해도 구독은 취소되지 않으며, Apple 또는 Google 계정에서 관리할 수 있습니다. 자세한 내용: https://yulalab.com/ko/privacy/motion\n\nYula Lab · support@yulalab.com",
  },
  id: {
    subject: "Setujui akun Yula Lab anak Anda",
    refusal: {
      kept:
        "Jika Anda menolak, akun tetap dibatasi; penolakan tidak menghapus akun.",
      deleted: "Jika Anda menolak, akun akan dihapus.",
    },
    text:
      "Halo,\n\nAnak Anda ingin membuat akun Yula Lab dan mencantumkan Anda sebagai orang tua atau wali. Satu akun Yula Lab digunakan bersama di lima aplikasi Yula Lab (Ostinato, Choreia, JabLab, Gravita, dan Lissom). Karena usia dan negaranya, kami memerlukan persetujuan Anda sebelum fitur akun dibuka.\n\nYang kami simpan tentang anak Anda: alamat email, bulan dan tahun lahir yang dimasukkan, negara, dan nama tampilan yang dipilih. Riwayat latihan tetap di perangkatnya. Kami tidak mengirim pemasaran kepada remaja dan tidak menampilkan iklan yang dipersonalisasi.\n\nSetujui atau tolak di sini (tautan berlaku hingga {expiresAt}):\n{link}\n\n{refusal} Jika Anda tidak mengharapkan email ini, abaikan saja: akun yang belum disetujui tetap dibatasi.\n\nAnak Anda mungkin telah membeli langganan melalui kontrol keluarga di toko aplikasi (mis. Ask to Buy dari Apple atau persetujuan orang tua di Google Play). Menolak atau menghapus akun tidak membatalkan langganan tersebut; Anda dapat mengelolanya di akun Apple atau Google. Detail: https://yulalab.com/id/privacy/motion\n\nYula Lab · support@yulalab.com",
  },
  pl: {
    subject: "Zatwierdź konto Yula Lab swojego dziecka",
    refusal: {
      kept:
        "Jeśli odrzucisz, konto pozostanie ograniczone; odmowa nie usuwa konta.",
      deleted: "Jeśli odrzucisz, konto zostanie usunięte.",
    },
    text:
      "Dzień dobry,\n\nTwoje dziecko chce założyć konto Yula Lab i wskazało Cię jako rodzica lub opiekuna. Jedno konto Yula Lab jest wspólne dla pięciu aplikacji Yula Lab (Ostinato, Choreia, JabLab, Gravita i Lissom). Ze względu na wiek i kraj potrzebujemy Twojej zgody, zanim funkcje konta zostaną odblokowane.\n\nJakie dane Twojego dziecka przechowujemy: adres e-mail, podany miesiąc i rok urodzenia, kraj oraz wybraną nazwę wyświetlaną. Historia ćwiczeń zostaje na urządzeniu. Nie wysyłamy nastolatkom treści marketingowych i nie wyświetlamy im spersonalizowanych reklam.\n\nZatwierdź lub odrzuć tutaj (link jest ważny do {expiresAt}):\n{link}\n\n{refusal} Jeśli nie spodziewasz się tej wiadomości, możesz ją zignorować: niezatwierdzone konto pozostaje ograniczone.\n\nTwoje dziecko mogło kupić subskrypcję za pomocą kontroli rodzicielskiej w sklepie (np. Ask to Buy w Apple lub zgody rodzica w Google Play). Ani odmowa, ani usunięcie konta jej nie anuluje; możesz nią zarządzać na koncie Apple lub Google. Szczegóły: https://yulalab.com/pl/privacy/motion\n\nYula Lab · support@yulalab.com",
  },
  hi: {
    subject: "अपने किशोर के Yula Lab खाते को स्वीकृति दें",
    refusal: {
      kept: "अस्वीकार करने पर खाता सीमित रहेगा; इससे खाता मिटाया नहीं जाता।",
      deleted: "अस्वीकार करने पर खाता मिटा दिया जाएगा।",
    },
    text:
      "नमस्ते,\n\nआपके किशोर ने Yula Lab खाता बनाने का अनुरोध किया है और आपको अपने माता-पिता या अभिभावक के रूप में बताया है। एक Yula Lab खाता Yula Lab के पाँच ऐप (Ostinato, Choreia, JabLab, Gravita और Lissom) में साझा रूप से इस्तेमाल होता है। उनकी उम्र और देश के कारण खाते की सुविधाएँ खोलने से पहले आपकी स्वीकृति ज़रूरी है।\n\nहम आपके किशोर के बारे में क्या रखते हैं: ईमेल पता, दर्ज किया गया जन्म का महीना और वर्ष, देश और चुना गया प्रदर्शन नाम। अभ्यास का इतिहास उनके डिवाइस पर ही रहता है। हम किशोरों को कोई मार्केटिंग नहीं भेजते और उन्हें निजीकृत विज्ञापन नहीं दिखाते।\n\nयहाँ स्वीकृति दें या अस्वीकार करें (लिंक {expiresAt} तक मान्य है):\n{link}\n\n{refusal} अगर आपको इस ईमेल की उम्मीद नहीं थी, तो इसे अनदेखा करें: बिना स्वीकृति वाला खाता सीमित रहता है।\n\nहो सकता है आपके किशोर ने स्टोर के फ़ैमिली कंट्रोल (जैसे Apple का Ask to Buy या Google Play की माता-पिता की स्वीकृति) से सदस्यता खरीदी हो। अस्वीकार करने या खाता मिटाने से वह सदस्यता रद्द नहीं होती; आप उसे Apple या Google खाते में प्रबंधित कर सकते हैं। विवरण: https://yulalab.com/hi/privacy/motion\n\nYula Lab · support@yulalab.com",
  },
  "zh-Hans": {
    subject: "请批准你孩子的 Yula Lab 账户",
    refusal: {
      kept: "如果你拒绝，该账户将继续受限；拒绝不会删除该账户。",
      deleted: "如果你拒绝，该账户将被删除。",
    },
    text:
      "你好：\n\n你的孩子申请创建 Yula Lab 账户，并将你填写为家长或监护人。一个 Yula Lab 账户由 Yula Lab 的五个应用（Ostinato、Choreia、JabLab、Gravita 和 Lissom）共用。根据孩子的年龄和所在国家，在开放账户功能前需要你的同意。\n\n我们保存的孩子信息：电子邮件地址、填写的出生年月、国家以及选择的显示名称。练习记录保存在孩子的设备上。我们不向青少年发送营销信息，也不展示个性化广告。\n\n请在此批准或拒绝（链接有效期至 {expiresAt}）：\n{link}\n\n{refusal}如果你没有预期收到此邮件，可以忽略：未获批准的账户将继续受限。\n\n你的孩子可能已通过商店的家庭控制功能（例如 Apple 的“购买前询问”或 Google Play 家长批准）购买了订阅。拒绝或删除账户都不会取消该订阅；你可以在 Apple 或 Google 账户中管理。详情：https://yulalab.com/zh-Hans/privacy/motion\n\nYula Lab · support@yulalab.com",
  },
};

export const consentLocales = Object.keys(copy);

export function consentEmail(
  locale: string,
  values: { link: string; expiresAt: string },
  refusal: "kept" | "deleted",
  mode: NoticeMode = { notice: false, takeBackByLink: false },
): Mail {
  const language = locale.split("-")[0].toLowerCase();
  const key = copy[locale]
    ? locale
    : language === "es"
    ? "es-419"
    : language === "pt"
    ? "pt-BR"
    : language === "zh"
    ? "zh-Hans"
    : copy[language]
    ? language
    : "en";
  const chosen = copy[key];
  // Replace each placeholder once; inserted values are never re-expanded.
  const fill = (text: string) =>
    text.replace(
      /\{(link|expiresAt|refusal)\}/g,
      (_, name: "link" | "expiresAt" | "refusal") =>
        name === "refusal" ? chosen.refusal[refusal] : values[name],
    );
  return {
    subject: chosen.subject,
    text: fill(withConsentNotice(chosen.text, key, mode, "account")),
  };
}
