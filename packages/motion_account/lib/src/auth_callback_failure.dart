import 'package:supabase_flutter/supabase_flutter.dart';

/// OST-094: the class of a failed auth-callback link (a sign-in, recovery or
/// confirmation link that could not be used). Only the class is exposed, never
/// the raw server text, which may carry personal data.
enum MotionAuthCallbackFailure {
  /// The link or its code has expired.
  expired,

  /// The link is malformed, already used, or does not belong to this device.
  invalid,

  /// The provider or the user refused access.
  accessDenied,

  /// A callback failure that fits no other class.
  unknown,
}

const _expiredCodes = {'otp_expired', 'flow_state_expired'};
const _invalidCodes = {
  'flow_state_not_found',
  'bad_code_verifier',
  'bad_oauth_state',
  'bad_oauth_callback',
  'validation_failed',
};

/// Pure classifier. Reads `code`, then `statusCode` (the SDK stores a URL's
/// `error_code` there), then falls back to the message. The message is only
/// matched, never returned.
MotionAuthCallbackFailure classifyAuthCallbackFailure(AuthException error) {
  final codes = [error.code, error.statusCode].map((c) => c?.toLowerCase());
  // The SDK puts a URL's `error` in code and its `error_code` in statusCode, so
  // the specific expired/invalid codes win over the generic access_denied.
  for (final c in codes) {
    if (_expiredCodes.contains(c)) return MotionAuthCallbackFailure.expired;
  }
  for (final c in codes) {
    if (_invalidCodes.contains(c)) return MotionAuthCallbackFailure.invalid;
  }
  if (codes.contains('access_denied')) {
    return MotionAuthCallbackFailure.accessDenied;
  }
  final m = error.message.toLowerCase();
  if (m.contains('expired')) return MotionAuthCallbackFailure.expired;
  if (m.contains('access denied') || m.contains('access_denied')) {
    return MotionAuthCallbackFailure.accessDenied;
  }
  if (m.contains('invalid') ||
      m.contains('code verifier') ||
      m.contains('flow state')) {
    return MotionAuthCallbackFailure.invalid;
  }
  return MotionAuthCallbackFailure.unknown;
}
