// OST-094: the class of a failed auth-callback link, never its raw text.
import 'package:flutter_test/flutter_test.dart';
import 'package:motion_account/motion_account.dart';
import 'package:supabase_flutter/supabase_flutter.dart';

void main() {
  MotionAuthCallbackFailure classify(AuthException e) =>
      classifyAuthCallbackFailure(e);

  test('expired codes', () {
    for (final code in ['otp_expired', 'flow_state_expired']) {
      expect(
        classify(AuthException('x', code: code)),
        MotionAuthCallbackFailure.expired,
      );
    }
  });

  test('invalid or used codes', () {
    for (final code in [
      'flow_state_not_found',
      'bad_code_verifier',
      'bad_oauth_state',
      'bad_oauth_callback',
      'validation_failed',
    ]) {
      expect(
        classify(AuthException('x', code: code)),
        MotionAuthCallbackFailure.invalid,
      );
    }
  });

  test('access denied from the code or the status slot', () {
    expect(
      classify(const AuthException('x', code: 'access_denied')),
      MotionAuthCallbackFailure.accessDenied,
    );
    // The SDK puts the URL's error_code into statusCode.
    expect(
      classify(
        const AuthException(
          'Email link is invalid or has expired',
          statusCode: 'otp_expired',
        ),
      ),
      MotionAuthCallbackFailure.expired,
    );
    expect(
      classify(const AuthException('x', statusCode: 'access_denied')),
      MotionAuthCallbackFailure.accessDenied,
    );
  });

  test('message fallback when no code is present', () {
    expect(
      classify(const AuthException('Email link is invalid or has expired')),
      MotionAuthCallbackFailure.expired,
    );
    expect(
      classify(
        const AuthException(
          'Code verifier could not be found in local storage.',
        ),
      ),
      MotionAuthCallbackFailure.invalid,
    );
    expect(
      classify(const AuthException('Access denied by the user')),
      MotionAuthCallbackFailure.accessDenied,
    );
  });

  test('anything else is unknown', () {
    expect(
      classify(const AuthException('something odd')),
      MotionAuthCallbackFailure.unknown,
    );
    expect(
      classify(const AuthApiException('x', statusCode: '400')),
      MotionAuthCallbackFailure.unknown,
    );
  });

  test('real SDK combination: code carries error, statusCode error_code', () {
    expect(
      classify(
        const AuthException(
          'Email link is invalid or has expired',
          code: 'access_denied',
          statusCode: 'otp_expired',
        ),
      ),
      MotionAuthCallbackFailure.expired,
    );
    for (final sc in ['flow_state_not_found', 'bad_code_verifier']) {
      expect(
        classify(AuthException('x', code: 'access_denied', statusCode: sc)),
        MotionAuthCallbackFailure.invalid,
      );
    }
    expect(
      classify(const AuthException('x', code: 'access_denied')),
      MotionAuthCallbackFailure.accessDenied,
    );
  });

  test('characterization: legacy access_denied link without error_code', () {
    // Old links carry only `error=access_denied` (+ error_description), so
    // the SDK leaves statusCode empty.
    expect(
      classify(const AuthException('x', code: 'access_denied')),
      MotionAuthCallbackFailure.accessDenied,
    );
    expect(
      classify(
        const AuthException(
          'The user denied the request',
          code: 'access_denied',
        ),
      ),
      MotionAuthCallbackFailure.accessDenied,
    );
    expect(
      classify(const AuthException('access_denied')),
      MotionAuthCallbackFailure.accessDenied,
    );
  });
}
