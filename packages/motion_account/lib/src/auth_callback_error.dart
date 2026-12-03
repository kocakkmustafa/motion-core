import 'package:supabase_flutter/supabase_flutter.dart';

/// OST-059: true when an error on the auth state stream is a deep-link
/// callback failure (a failed `?code=` exchange, a missing PKCE verifier) that
/// says nothing about the session that is already open.
///
/// Network errors ([AuthRetryableFetchException]) and non-auth errors are NOT
/// callback failures: they keep the old "identity unavailable" behaviour.
/// Internal to the package (not exported from `motion_account.dart`).
bool isCallbackAuthError(Object error) =>
    error is AuthException && error is! AuthRetryableFetchException;
