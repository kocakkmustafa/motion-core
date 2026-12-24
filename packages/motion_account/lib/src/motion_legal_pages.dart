import 'motion_account_localizations.dart';

/// The public legal pages in the language the account texts are shown in. The
/// site serves Turkish without a language in the path and every other language
/// of the catalog under its own tag; a language without a catalog reads the
/// English texts and gets the English page.
Uri motionTermsPage(MotionAccountLocalizations strings) =>
    _legalPage(strings, 'terms');

Uri motionPrivacyPage(MotionAccountLocalizations strings) =>
    _legalPage(strings, 'privacy/motion');

Uri _legalPage(MotionAccountLocalizations strings, String page) {
  final tag = strings.locale.toLanguageTag();
  return Uri.parse(
    tag == 'tr'
        ? 'https://yulalab.com/$page'
        : 'https://yulalab.com/$tag/$page',
  );
}
