// OST-094: the runtime publishes the class of a failed callback link.
import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:motion_account/motion_account.dart';
import 'package:supabase_flutter/supabase_flutter.dart';

const _alice = '00000000-0000-4000-8000-000000000001';

Future<(SupabaseClient, MotionAccountRuntime)> _boot() async {
  final httpClient = MockClient((request) async {
    if (request.url.path.endsWith('/user')) {
      return http.Response(
        jsonEncode({
          'id': _alice,
          'aud': 'authenticated',
          'created_at': '2026-09-24T00:00:00Z',
          'app_metadata': <String, dynamic>{},
        }),
        200,
        headers: {'content-type': 'application/json'},
      );
    }
    throw StateError('Unexpected synthetic request: ${request.url.path}');
  });
  final client = SupabaseClient(
    'https://motion.example.invalid',
    'public-test-key',
    authOptions: const AuthClientOptions(autoRefreshToken: false),
    httpClient: httpClient,
  );
  final runtime = MotionAccountRuntime.forTesting(
    client: client,
    app: MotionApp.ostinato,
    onDeletedAccount: (_) async {},
  );
  addTearDown(() async {
    runtime.dispose();
    await client.dispose();
    httpClient.close();
  });
  return (client, runtime);
}

Future<void> _publish(SupabaseClient client, Object error) async {
  // ignore: invalid_use_of_internal_member
  client.auth.notifyException(error, StackTrace.current);
  await Future<void>.delayed(Duration.zero);
  await Future<void>.delayed(Duration.zero);
}

Future<void> _emit(SupabaseClient client, AuthChangeEvent event) async {
  // ignore: invalid_use_of_internal_member
  client.auth.notifyAllSubscribers(event);
  await Future<void>.delayed(Duration.zero);
  await Future<void>.delayed(Duration.zero);
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  test('starts empty', () async {
    final (_, runtime) = await _boot();
    expect(runtime.callbackFailure.value, isNull);
  });

  test('an expired link is published as a class', () async {
    final (client, runtime) = await _boot();
    await _publish(
      client,
      const AuthException('raw server text', statusCode: 'otp_expired'),
    );
    expect(runtime.callbackFailure.value, MotionAuthCallbackFailure.expired);
  });

  test('clearCallbackFailure empties it', () async {
    final (client, runtime) = await _boot();
    await _publish(client, const AuthException('x', code: 'bad_code_verifier'));
    expect(runtime.callbackFailure.value, MotionAuthCallbackFailure.invalid);
    runtime.clearCallbackFailure();
    expect(runtime.callbackFailure.value, isNull);
  });

  test('a network error is not a callback failure', () async {
    final (client, runtime) = await _boot();
    await _publish(client, AuthRetryableFetchException(message: 'offline'));
    expect(runtime.callbackFailure.value, isNull);
  });

  test('a non-auth error is not a callback failure', () async {
    final (client, runtime) = await _boot();
    await _publish(client, StateError('boom'));
    expect(runtime.callbackFailure.value, isNull);
  });

  test('a later successful sign-in clears it', () async {
    final (client, runtime) = await _boot();
    await _publish(client, const AuthException('x', code: 'otp_expired'));
    expect(runtime.callbackFailure.value, isNotNull);
    await client.auth.setInitialSession(
      jsonEncode({
        'access_token': 'session-of-alice',
        'refresh_token': 'synthetic-refresh',
        'token_type': 'bearer',
        'expires_at': 4102444800,
        'expires_in': 3600,
        'user': {
          'id': _alice,
          'aud': 'authenticated',
          'created_at': '2026-09-24T00:00:00Z',
          'app_metadata': <String, dynamic>{},
        },
      }),
    );
    await Future<void>.delayed(Duration.zero);
    await Future<void>.delayed(Duration.zero);
    expect(runtime.callbackFailure.value, isNull);
  });

  test('expired email link (access_denied + otp_expired) is expired', () async {
    final (client, runtime) = await _boot();
    await _publish(
      client,
      const AuthException(
        'Email link is invalid or has expired',
        code: 'access_denied',
        statusCode: 'otp_expired',
      ),
    );
    expect(runtime.callbackFailure.value, MotionAuthCallbackFailure.expired);
  });

  test('a signedIn event resets a published failure to null', () async {
    final (client, runtime) = await _boot();
    await _publish(client, const AuthException('x', code: 'otp_expired'));
    expect(runtime.callbackFailure.value, MotionAuthCallbackFailure.expired);
    await _emit(client, AuthChangeEvent.signedIn);
    expect(runtime.callbackFailure.value, isNull);
  });

  test('a passwordRecovery event resets a published failure to null', () async {
    final (client, runtime) = await _boot();
    await _publish(client, const AuthException('x', code: 'otp_expired'));
    expect(runtime.callbackFailure.value, MotionAuthCallbackFailure.expired);
    await _emit(client, AuthChangeEvent.passwordRecovery);
    expect(runtime.callbackFailure.value, isNull);
  });
}
