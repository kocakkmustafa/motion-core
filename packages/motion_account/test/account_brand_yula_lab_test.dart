import 'package:flutter_test/flutter_test.dart';
import 'package:motion_account/motion_account.dart';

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
}
