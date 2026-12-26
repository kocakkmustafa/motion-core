import 'package:flutter_test/flutter_test.dart';
import 'package:motion_account/motion_account.dart';

// Strings that named the account and used to say "Motion account".
const _accountNamed = <MotionAccountString>[
  MotionAccountString.cleanupPending,
  MotionAccountString.accountTitle,
  MotionAccountString.deleteMotionAccount,
  MotionAccountString.signInFirst,
  MotionAccountString.deletionUnknown,
  MotionAccountString.ageBlocked,
  MotionAccountString.ageUndeclared,
  MotionAccountString.ageBlockedParentPath,
  MotionAccountString.ageBlockedAccountParentPath,
];

void main() {
  // K-76: user-facing brand is "Yula Lab"; only the "Motion+" membership name
  // keeps "Motion".
  test('no template names the Motion brand except Motion+', () {
    for (final key in MotionAccountString.values) {
      for (final locale in MotionAccountLocalizations.supportedLocales) {
        final template = MotionAccountLocalizations.templateFor(locale, key);
        final rest = template.replaceAll('Motion+', '');
        expect(rest.contains('Motion'), isFalse, reason: '$locale/$key');
      }
    }
  });

  test('account-naming templates carry "Yula Lab" in every locale', () {
    for (final key in _accountNamed) {
      for (final locale in MotionAccountLocalizations.supportedLocales) {
        final template = MotionAccountLocalizations.templateFor(locale, key);
        expect(template, contains('Yula Lab'), reason: '$locale/$key');
      }
    }
  });

  test('the matcher fails for a template without "Yula Lab"', () {
    expect(
      () => expect('Hesabın silindi.', contains('Yula Lab')),
      throwsA(isA<TestFailure>()),
    );
  });
}
