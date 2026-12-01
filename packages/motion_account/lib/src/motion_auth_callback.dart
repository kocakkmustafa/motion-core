/// Parameters of an implicit-flow session. A link carrying any of them would
/// let Supabase adopt a session chosen by whoever crafted the link.
const _implicitSessionParameters = <String>[
  'access_token',
  'refresh_token',
  'provider_token',
  'provider_refresh_token',
  'token_type',
  'expires_in',
];

/// Decides whether an incoming deep link is an auth callback this app may hand
/// to Supabase's session detection.
///
/// Accepts only a PKCE `code` return or an auth error return. An implicit
/// session (`access_token` and friends) is never accepted, in the query or in
/// the fragment (DEN-GV-39: session fixation through a forged link).
///
/// Never throws: a link with an invalid escape (`?code=%FF`) is not a callback.
/// The predicate runs outside any guard in supabase_flutter's deep-link
/// handler, so an exception here would surface as an unhandled async error.
bool isMotionAuthCallback(Uri uri, Uri redirect) {
  try {
    return _isMotionAuthCallback(uri, redirect);
  } on FormatException {
    return false;
  } on ArgumentError {
    return false;
  }
}

bool _isMotionAuthCallback(Uri uri, Uri redirect) {
  if (uri.scheme != redirect.scheme ||
      uri.host != redirect.host ||
      uri.path != redirect.path) {
    return false;
  }
  // Supabase's session parser folds the fragment into the query before it
  // reads parameters; look at the same merged view so nothing hides in either.
  final raw = uri.toString();
  final merged = uri.hasQuery
      ? Uri.parse(raw.replaceAll('#', '&'))
      : Uri.parse(raw.replaceAll('#', '?'));
  final parameters = merged.queryParametersAll;
  if (_implicitSessionParameters.any(parameters.containsKey)) return false;
  final hasCode = (parameters['code'] ?? const <String>[]).any(
    (value) => value.isNotEmpty,
  );
  final hasError =
      parameters.containsKey('error') ||
      parameters.containsKey('error_code') ||
      parameters.containsKey('error_description');
  return hasCode || hasError;
}
