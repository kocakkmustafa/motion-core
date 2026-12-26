import 'package:flutter/material.dart';

import 'motion_account_localizations.dart';

/// What the person chose in [MotionDeleteAccountDialog]. Closing the dialog
/// another way returns null, the same as "cancel".
sealed class MotionDeleteChoice {
  const MotionDeleteChoice();
}

final class MotionDeleteConfirmed extends MotionDeleteChoice {
  const MotionDeleteConfirmed(this.password);
  final String password;
}

final class MotionDeleteForgotPassword extends MotionDeleteChoice {
  const MotionDeleteForgotPassword();
}

/// Package-internal: the deletion dialog asks for the account password.
class MotionDeleteAccountDialog extends StatefulWidget {
  const MotionDeleteAccountDialog({super.key, this.onManageSubscription});

  final VoidCallback? onManageSubscription;

  @override
  State<MotionDeleteAccountDialog> createState() =>
      _MotionDeleteAccountDialogState();
}

class _MotionDeleteAccountDialogState extends State<MotionDeleteAccountDialog> {
  final _password = TextEditingController();
  bool _missing = false;

  @override
  void dispose() {
    _password.dispose();
    super.dispose();
  }

  void _confirm() {
    if (_password.text.isEmpty) {
      setState(() => _missing = true);
      return;
    }
    Navigator.pop(context, MotionDeleteConfirmed(_password.text));
  }

  @override
  Widget build(BuildContext context) {
    final strings = MotionAccountLocalizations.of(context);
    final ask = motionDeletePasswordNeeded(strings.locale);
    final manageSubscription = widget.onManageSubscription;
    return AlertDialog(
      // The whole deletion text must stay reachable at large text or on a
      // small screen. A dialog that fits looks the same as without it.
      scrollable: true,
      title: Text(strings.text(MotionAccountString.deleteMotionAccount)),
      content: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(strings.text(MotionAccountString.deleteExplanation)),
          const SizedBox(height: 12),
          Text(strings.text(MotionAccountString.deleteOtherDevices)),
          if (manageSubscription != null)
            Align(
              alignment: AlignmentDirectional.centerStart,
              child: TextButton(
                onPressed: manageSubscription,
                child: Text(
                  strings.text(MotionAccountString.manageStoreSubscription),
                ),
              ),
            ),
          const SizedBox(height: 16),
          TextField(
            controller: _password,
            obscureText: true,
            enableSuggestions: false,
            autocorrect: false,
            autofillHints: const [AutofillHints.password],
            onChanged: (_) {
              if (_missing) setState(() => _missing = false);
            },
            decoration: InputDecoration(
              labelText: strings.text(MotionAccountString.password),
              helperText: ask,
              helperMaxLines: 5,
              errorText: _missing ? ask : null,
              errorMaxLines: 5,
            ),
          ),
          Align(
            alignment: AlignmentDirectional.centerStart,
            child: TextButton(
              onPressed: () =>
                  Navigator.pop(context, const MotionDeleteForgotPassword()),
              child: Text(strings.text(MotionAccountString.forgotPassword)),
            ),
          ),
        ],
      ),
      actions: [
        TextButton(
          onPressed: () => Navigator.pop(context),
          child: Text(strings.text(MotionAccountString.cancel)),
        ),
        FilledButton(
          onPressed: _confirm,
          child: Text(strings.text(MotionAccountString.confirmDeleteAccount)),
        ),
      ],
    );
  }
}

/// Under the password field of the deletion dialog.
String motionDeletePasswordNeeded(Locale locale) =>
    _needed[locale.languageCode] ?? _needed['en']!;

/// The server did not accept the password; no deletion was sent.
String motionDeletePasswordWrong(Locale locale) =>
    _wrong[locale.languageCode] ?? _wrong['en']!;

const _needed = <String, String>{
  'tr': 'Hesabı silmek için şifreni gir.',
  'en': 'Enter your password to delete the account.',
  'es': 'Ingresa tu contraseña para eliminar la cuenta.',
  'pt': 'Digite sua senha para excluir a conta.',
  'de': 'Gib dein Passwort ein, um das Konto zu löschen.',
  'fr': 'Saisis ton mot de passe pour supprimer le compte.',
  'ja': 'アカウントを削除するには、パスワードを入力してください。',
  'ar': 'أدخِل كلمة المرور لحذف الحساب.',
  'it': "Inserisci la password per eliminare l'account.",
  'ko': '계정을 삭제하려면 비밀번호를 입력하세요.',
  'id': 'Masukkan kata sandimu untuk menghapus akun.',
  'pl': 'Wprowadź hasło, aby usunąć konto.',
  'hi': 'खाता मिटाने के लिए अपना पासवर्ड डालें।',
  'zh': '请输入密码以删除账户。',
};

const _wrong = <String, String>{
  'tr': 'Bu şifre doğru değil. Hesabın silinmedi.',
  'en': 'That password is not correct. Your account was not deleted.',
  'es': 'Esa contraseña no es correcta. Tu cuenta no se eliminó.',
  'pt': 'Essa senha não está correta. Sua conta não foi excluída.',
  'de': 'Das Passwort stimmt nicht. Dein Konto wurde nicht gelöscht.',
  'fr': 'Ce mot de passe est incorrect. Ton compte n’a pas été supprimé.',
  'ja': 'パスワードが正しくありません。アカウントは削除されていません。',
  'ar': 'كلمة المرور غير صحيحة. لم يُحذف حسابك.',
  'it': 'La password non è corretta. Il tuo account non è stato eliminato.',
  'ko': '비밀번호가 올바르지 않습니다. 계정은 삭제되지 않았습니다.',
  'id': 'Kata sandi itu tidak benar. Akunmu tidak dihapus.',
  'pl': 'To hasło jest nieprawidłowe. Twoje konto nie zostało usunięte.',
  'hi': 'यह पासवर्ड सही नहीं है। आपका खाता नहीं मिटाया गया।',
  'zh': '密码不正确。你的账户未被删除。',
};
