// What the first mail tells a parent about themselves (O2-057): who we are,
// where the address came from, how long it is kept, and how an approval is
// taken back. Fourteen languages, for both consent mails. MOTION_CONSENT_NOTICE
// and MOTION_CONSENT_WITHDRAW switch it on; without them the mails are unchanged.
// The sentences promise two jobs: the daily clean-up in the database (the
// fingerprint of an unanswered request) and the 30 day rule of the mailbox
// (our copy of the mail). Both must run before MOTION_CONSENT_NOTICE is set.

export type ConsentNotice = {
  // Who we are.
  who: string;
  // Account mail only; the device mail says this in its own words.
  source: string;
  // Device mail only: an approval there is used up by one account.
  oneChild: string;
  // Our copy of the mail.
  copy: string;
  // How to take the approval back: with the link, or through support.
  takeBackLink: string;
  takeBackSupport: string;
  // What taking it back does.
  effect: string;
};

export const consentNotices: Record<string, ConsentNotice> = {
  en: {
    who:
      "Who we are: Yula Lab, the maker of these apps. The person responsible for the data is named at https://yulalab.com/en/privacy/motion.",
    source:
      "Your teen typed your email address into the app. We use it only to ask for this approval. Our database holds it only as a fingerprint, not in readable form, and removes that once you decide or once the link has expired. The record of your decision and its date stays as long as the account exists.",
    oneChild:
      "This approval is for one child and one account. A brother or sister needs a request of their own.",
    copy: "We delete our copy of this email after 30 days.",
    takeBackLink:
      "You can take your approval back at any time: open this same link again.",
    takeBackSupport:
      "You can take your approval back at any time: write to support@yulalab.com. We do it within 30 days.",
    effect:
      "The account then becomes limited again, until the age at which it no longer needs your approval. It is not deleted, and a subscription bought in the store is not cancelled.",
  },
  tr: {
    who:
      "Biz kimiz: bu uygulamaları yapan Yula Lab. Verilerden sorumlu kişinin adı https://yulalab.com/privacy/motion adresinde yazar.",
    source:
      "E-posta adresini uygulamaya çocuğun yazdı. Adresini yalnız bu onayı istemek için kullanırız. Veritabanımızda okunabilir biçimde değil, yalnız parmak izi olarak durur; karar verdiğinde ya da bağlantının süresi dolduğunda bunu sileriz. Kararının ve tarihinin kaydı hesap var olduğu sürece kalır.",
    oneChild:
      "Bu onay tek bir çocuk ve tek bir hesap içindir. Kardeşi için ayrı bir istek gerekir.",
    copy: "Bu e-postanın bizdeki kopyasını 30 gün sonra sileriz.",
    takeBackLink:
      "Onayını istediğin zaman geri alabilirsin: bu bağlantıyı yeniden aç.",
    takeBackSupport:
      "Onayını istediğin zaman geri alabilirsin: support@yulalab.com adresine yaz. En geç 30 gün içinde işleriz.",
    effect:
      "Hesap o zaman, senin onayına artık gerek kalmayan yaşa kadar yeniden kısıtlanır. Hesap silinmez, mağazadan alınmış abonelik de iptal olmaz.",
  },
  "es-419": {
    who:
      "Quiénes somos: Yula Lab, creador de estas apps. La persona responsable de los datos figura en https://yulalab.com/es-419/privacy/motion.",
    source:
      "Tu hijo o hija escribió tu correo electrónico en la app. Lo usamos solo para pedir esta aprobación. En nuestra base de datos está solo como una huella, no en forma legible, y la eliminamos cuando decides o cuando el enlace vence. El registro de tu decisión y su fecha se conserva mientras exista la cuenta.",
    oneChild:
      "Esta aprobación es para un solo niño o niña y una sola cuenta. Un hermano o una hermana necesita su propia solicitud.",
    copy: "Eliminamos nuestra copia de este correo después de 30 días.",
    takeBackLink:
      "Puedes retirar tu aprobación en cualquier momento: vuelve a abrir este mismo enlace.",
    takeBackSupport:
      "Puedes retirar tu aprobación en cualquier momento: escribe a support@yulalab.com. Lo haremos en un máximo de 30 días.",
    effect:
      "La cuenta vuelve a quedar limitada hasta la edad en la que ya no necesite tu aprobación. No se elimina, y una suscripción comprada en la tienda no se cancela.",
  },
  "pt-BR": {
    who:
      "Quem somos: a Yula Lab, criadora destes apps. O nome da pessoa responsável pelos dados está em https://yulalab.com/pt-BR/privacy/motion.",
    source:
      "Seu filho ou filha digitou seu e-mail no app. Nós o usamos só para pedir esta aprovação. No nosso banco de dados ele fica apenas como uma impressão digital, não em forma legível, e nós a removemos quando você decide ou quando o link expira. O registro da sua decisão e a data ficam enquanto a conta existir.",
    oneChild:
      "Esta aprovação vale para uma única criança e uma única conta. Um irmão ou uma irmã precisa de um pedido próprio.",
    copy: "Excluímos a nossa cópia deste e-mail após 30 dias.",
    takeBackLink:
      "Você pode retirar sua aprovação a qualquer momento: abra este mesmo link de novo.",
    takeBackSupport:
      "Você pode retirar sua aprovação a qualquer momento: escreva para support@yulalab.com. Fazemos isso em até 30 dias.",
    effect:
      "A conta volta a ficar limitada até a idade em que não precisar mais da sua aprovação. Ela não é excluída, e uma assinatura comprada na loja não é cancelada.",
  },
  de: {
    who:
      "Wer wir sind: Yula Lab, der Hersteller dieser Apps. Die für die Daten verantwortliche Person steht unter https://yulalab.com/de/privacy/motion.",
    source:
      "Dein Kind hat deine E-Mail-Adresse in der App eingegeben. Wir nutzen sie nur, um dich um diese Zustimmung zu bitten. In unserer Datenbank steht sie nicht lesbar, sondern nur als Fingerabdruck; diesen entfernen wir, sobald du entschieden hast oder der Link abgelaufen ist. Der Nachweis deiner Entscheidung mit Datum bleibt, solange das Konto besteht.",
    oneChild:
      "Diese Zustimmung gilt für ein Kind und ein Konto. Für ein Geschwisterkind ist eine eigene Anfrage nötig.",
    copy: "Unsere Kopie dieser E-Mail löschen wir nach 30 Tagen.",
    takeBackLink:
      "Du kannst deine Zustimmung jederzeit zurücknehmen: Öffne einfach denselben Link noch einmal.",
    takeBackSupport:
      "Du kannst deine Zustimmung jederzeit zurücknehmen: Schreib an support@yulalab.com. Wir erledigen das innerhalb von 30 Tagen.",
    effect:
      "Das Konto wird dann wieder eingeschränkt, bis zu dem Alter, ab dem deine Zustimmung nicht mehr nötig ist. Es wird nicht gelöscht, und ein im Store gekauftes Abo wird dadurch nicht gekündigt.",
  },
  fr: {
    who:
      "Qui nous sommes : Yula Lab, le créateur de ces apps. La personne responsable des données est indiquée sur https://yulalab.com/fr/privacy/motion.",
    source:
      "Ton enfant a saisi ton adresse e-mail dans l’app. Nous l’utilisons uniquement pour demander cet accord. Notre base de données ne la contient que sous forme d’empreinte, non lisible, et nous supprimons celle-ci dès que tu as décidé ou que le lien a expiré. La trace de ta décision et sa date restent tant que le compte existe.",
    oneChild:
      "Cet accord vaut pour un seul enfant et un seul compte. Un frère ou une sœur doit faire sa propre demande.",
    copy: "Nous supprimons notre copie de cet e-mail après 30 jours.",
    takeBackLink:
      "Tu peux retirer ton accord à tout moment : ouvre à nouveau ce même lien.",
    takeBackSupport:
      "Tu peux retirer ton accord à tout moment : écris à support@yulalab.com. Nous le faisons sous 30 jours.",
    effect:
      "Le compte redevient alors limité, jusqu’à l’âge où ton accord n’est plus nécessaire. Il n’est pas supprimé, et un abonnement acheté dans le store n’est pas annulé.",
  },
  ja: {
    who:
      "私たちについて：これらのアプリを開発しているYula Labです。データの責任者の名前は https://yulalab.com/ja/privacy/motion に記載しています。",
    source:
      "あなたのメールアドレスは、お子さまがアプリに入力したものです。この承認をお願いするためだけに使います。データベースには読める形ではなく、照合用の値としてのみ保存し、あなたが決定した時点、またはリンクの期限が切れた後に削除します。決定の記録とその日付は、アカウントがある間保存されます。",
    oneChild:
      "この承認は、お子さま1人、アカウント1つに限り有効です。ごきょうだいには別のリクエストが必要です。",
    copy: "当方に残るこのメールの控えは30日後に削除します。",
    takeBackLink:
      "承認はいつでも取り消せます。このリンクをもう一度開いてください。",
    takeBackSupport:
      "承認はいつでも取り消せます。support@yulalab.com までご連絡ください。30日以内に対応します。",
    effect:
      "取り消すと、あなたの承認が不要になる年齢まで、アカウントは再び制限されます。アカウントは削除されず、ストアで購入したサブスクリプションも解約されません。",
  },
  ar: {
    who:
      "من نحن: Yula Lab، الجهة التي تطوّر هذه التطبيقات. اسم الشخص المسؤول عن البيانات مذكور في https://yulalab.com/ar/privacy/motion.",
    source:
      "كتب ابنك أو ابنتك عنوان بريدك الإلكتروني في التطبيق. نستخدمه فقط لطلب هذه الموافقة. لا تحتفظ به قاعدة بياناتنا بصيغة مقروءة، بل كبصمة رقمية فقط، ونحذفها عندما تتخذ قرارك أو بعد انتهاء صلاحية الرابط. يبقى سجل قرارك وتاريخه ما دام الحساب موجودًا.",
    oneChild:
      "هذه الموافقة لطفل واحد وحساب واحد. ويحتاج الأخ أو الأخت إلى طلب مستقل.",
    copy: "نحذف نسختنا من هذه الرسالة بعد 30 يومًا.",
    takeBackLink: "يمكنك سحب موافقتك في أي وقت: افتح هذا الرابط نفسه مرة أخرى.",
    takeBackSupport:
      "يمكنك سحب موافقتك في أي وقت: اكتب إلى support@yulalab.com. ننفّذ ذلك خلال 30 يومًا.",
    effect:
      "عندها يصبح الحساب مقيّدًا من جديد، حتى بلوغ السن التي لا تلزم فيها موافقتك. لا يُحذف الحساب، ولا يُلغى اشتراك تم شراؤه من المتجر.",
  },
  it: {
    who:
      "Chi siamo: Yula Lab, che realizza queste app. La persona responsabile dei dati è indicata su https://yulalab.com/it/privacy/motion.",
    source:
      "Tuo figlio o tua figlia ha inserito il tuo indirizzo email nell'app. Lo usiamo solo per chiedere questa approvazione. Nel nostro database non è leggibile: c'è solo come impronta, che eliminiamo quando decidi o quando il link è scaduto. La registrazione della tua decisione e la sua data restano finché esiste l'account.",
    oneChild:
      "Questa approvazione vale per un solo bambino o una sola bambina e per un solo account. Per un fratello o una sorella serve una richiesta separata.",
    copy: "Eliminiamo la nostra copia di questa email dopo 30 giorni.",
    takeBackLink:
      "Puoi revocare la tua approvazione in qualsiasi momento: apri di nuovo questo stesso link.",
    takeBackSupport:
      "Puoi revocare la tua approvazione in qualsiasi momento: scrivi a support@yulalab.com. Lo facciamo entro 30 giorni.",
    effect:
      "L'account torna quindi limitato, fino all'età in cui la tua approvazione non è più necessaria. Non viene eliminato e un abbonamento acquistato nello store non viene annullato.",
  },
  ko: {
    who:
      "저희는 이 앱들을 만드는 Yula Lab입니다. 데이터 책임자의 이름은 https://yulalab.com/ko/privacy/motion 에 나와 있습니다.",
    source:
      "귀하의 이메일 주소는 자녀가 앱에 입력한 것입니다. 이 승인을 요청하는 데에만 사용합니다. 데이터베이스에는 읽을 수 있는 형태가 아니라 식별값으로만 보관하며, 귀하가 결정하거나 링크가 만료된 뒤 삭제합니다. 결정 기록과 날짜는 계정이 있는 동안 보관됩니다.",
    oneChild:
      "이 승인은 자녀 한 명과 계정 하나에만 적용됩니다. 형제자매는 별도로 요청해야 합니다.",
    copy: "저희가 가진 이 메일의 사본은 30일 후에 삭제합니다.",
    takeBackLink:
      "승인은 언제든지 철회할 수 있습니다. 이 링크를 다시 열어 주세요.",
    takeBackSupport:
      "승인은 언제든지 철회할 수 있습니다. support@yulalab.com으로 메일을 보내 주세요. 30일 이내에 처리합니다.",
    effect:
      "그러면 승인이 더 이상 필요하지 않은 나이가 될 때까지 계정이 다시 제한됩니다. 계정은 삭제되지 않으며, 스토어에서 구매한 구독도 취소되지 않습니다.",
  },
  id: {
    who:
      "Siapa kami: Yula Lab, pembuat aplikasi-aplikasi ini. Nama orang yang bertanggung jawab atas data tercantum di https://yulalab.com/id/privacy/motion.",
    source:
      "Anak Anda mengetikkan alamat email Anda di aplikasi. Kami memakainya hanya untuk meminta persetujuan ini. Basis data kami menyimpannya hanya sebagai sidik digital, bukan dalam bentuk yang bisa dibaca, dan menghapusnya setelah Anda memutuskan atau setelah tautan kedaluwarsa. Catatan keputusan Anda dan tanggalnya disimpan selama akun ada.",
    oneChild:
      "Persetujuan ini berlaku untuk satu anak dan satu akun. Kakak atau adiknya memerlukan permintaan tersendiri.",
    copy: "Kami menghapus salinan email ini di pihak kami setelah 30 hari.",
    takeBackLink:
      "Anda dapat menarik persetujuan kapan saja: buka lagi tautan yang sama ini.",
    takeBackSupport:
      "Anda dapat menarik persetujuan kapan saja: tulis ke support@yulalab.com. Kami memprosesnya dalam 30 hari.",
    effect:
      "Akun kemudian dibatasi lagi, sampai usia ketika persetujuan Anda tidak diperlukan lagi. Akun tidak dihapus, dan langganan yang dibeli di toko aplikasi tidak dibatalkan.",
  },
  pl: {
    who:
      "Kim jesteśmy: Yula Lab, twórca tych aplikacji. Osoba odpowiedzialna za dane jest podana na stronie https://yulalab.com/pl/privacy/motion.",
    source:
      "Twój adres e-mail wpisało w aplikacji Twoje dziecko. Używamy go tylko po to, by poprosić o tę zgodę. W naszej bazie danych nie jest zapisany w czytelnej postaci, a jedynie jako skrót, który usuwamy, gdy podejmiesz decyzję lub gdy link wygaśnie. Zapis Twojej decyzji i jej data pozostają, dopóki istnieje konto.",
    oneChild:
      "Ta zgoda dotyczy jednego dziecka i jednego konta. Brat lub siostra potrzebuje osobnej prośby.",
    copy: "Naszą kopię tej wiadomości usuwamy po 30 dniach.",
    takeBackLink:
      "Zgodę możesz wycofać w każdej chwili: otwórz ponownie ten sam link.",
    takeBackSupport:
      "Zgodę możesz wycofać w każdej chwili: napisz na support@yulalab.com. Zrobimy to w ciągu 30 dni.",
    effect:
      "Konto zostanie wtedy ponownie ograniczone, do czasu osiągnięcia wieku, w którym Twoja zgoda nie jest już potrzebna. Nie zostanie usunięte, a subskrypcja kupiona w sklepie nie zostanie anulowana.",
  },
  hi: {
    who:
      "हम कौन हैं: ये ऐप बनाने वाली Yula Lab। डेटा के लिए ज़िम्मेदार व्यक्ति का नाम https://yulalab.com/hi/privacy/motion पर दिया गया है।",
    source:
      "आपका ईमेल पता आपके किशोर ने ऐप में लिखा है। हम इसका इस्तेमाल सिर्फ़ यह स्वीकृति माँगने के लिए करते हैं। हमारे डेटाबेस में यह पढ़ने लायक रूप में नहीं, सिर्फ़ एक फ़िंगरप्रिंट के रूप में रहता है, और आपके फ़ैसले के बाद या लिंक की समय-सीमा खत्म होने पर हम उसे हटा देते हैं। आपके फ़ैसले और उसकी तारीख़ का रिकॉर्ड खाता रहने तक रखा जाता है।",
    oneChild:
      "यह स्वीकृति एक ही बच्चे और एक ही खाते के लिए है। भाई या बहन के लिए अलग अनुरोध चाहिए।",
    copy: "इस ईमेल की हमारी प्रति हम 30 दिन बाद मिटा देते हैं।",
    takeBackLink: "आप अपनी स्वीकृति कभी भी वापस ले सकते हैं: यही लिंक दोबारा खोलें।",
    takeBackSupport:
      "आप अपनी स्वीकृति कभी भी वापस ले सकते हैं: support@yulalab.com पर लिखें। हम इसे 30 दिन के अंदर पूरा करते हैं।",
    effect:
      "इसके बाद खाता फिर से सीमित हो जाता है, उस उम्र तक जब आपकी स्वीकृति की ज़रूरत नहीं रहती। खाता मिटाया नहीं जाता, और स्टोर से खरीदी गई सदस्यता रद्द नहीं होती।",
  },
  "zh-Hans": {
    who:
      "我们是谁：Yula Lab，这些应用的开发者。数据负责人的姓名见 https://yulalab.com/zh-Hans/privacy/motion 。",
    source:
      "你的电子邮件地址是孩子在应用中填写的。我们仅用它来请求这项同意。我们的数据库不以可读形式保存它，只保存一个指纹值，并在你作出决定后或链接过期后将其删除。你的决定及其日期的记录会在账户存在期间保留。",
    oneChild: "此项同意仅适用于一个孩子和一个账户。兄弟姐妹需要另行提出请求。",
    copy: "我们会在30天后删除我方保存的这封邮件副本。",
    takeBackLink: "你可以随时撤回同意：再次打开这个链接即可。",
    takeBackSupport:
      "你可以随时撤回同意：请写信至 support@yulalab.com，我们会在30天内处理。",
    effect:
      "撤回后账户将再次受限，直到达到不再需要你同意的年龄。账户不会被删除，在商店购买的订阅也不会被取消。",
  },
};

export type NoticeMode = {
  // MOTION_CONSENT_NOTICE=on: who, where from, how long, how to take back.
  notice: boolean;
  // MOTION_CONSENT_WITHDRAW=link: the consent page offers it for this link,
  // so the mail says it too.
  takeBackByLink: boolean;
};

const PARAGRAPH = "\n\n";

// Adds the notice before the paragraph that holds the link and the way back
// after the paragraph behind it. Nothing of the mail itself changes.
export function withConsentNotice(
  text: string,
  language: string,
  mode: NoticeMode,
  kind: "account" | "device",
): string {
  if (!mode.notice && !mode.takeBackByLink) return text;
  const own = consentNotices[language];
  const parts = text.split(PARAGRAPH);
  const link = parts.findIndex((part) => part.includes("{link}"));
  const about = [
    own.who,
    kind === "account" ? own.source : own.oneChild,
    own.copy,
  ];
  const back = [
    mode.takeBackByLink ? own.takeBackLink : own.takeBackSupport,
    own.effect,
  ];
  // Japanese and Chinese put no space between sentences.
  const space = language === "ja" || language === "zh-Hans" ? "" : " ";
  parts.splice(link + 2, 0, back.join(space));
  if (mode.notice) parts.splice(link, 0, about.join(space));
  return parts.join(PARAGRAPH);
}
