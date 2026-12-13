// OST-059: an auth/callback error must not close a verified session.
//
// supabase_flutter's deep-link handler turns a failed `?code=` exchange (a
// foreign or malformed callback link, a missing PKCE verifier) into an ERROR on
// the auth state stream (`auth.notifyException`). The runtime used to treat every
// stream error as "identity unavailable", so one stray link locked a signed-in
// user out of the account gate. These tests inject the same error the SDK
// injects and watch the identity phase.
//
// Tests 1 and 2 are the RED ones (they fail before the fix). Tests 3 to 8 guard
// the behaviour that must stay: an unreachable server, a non-auth stream error,
// a signed-out device, a network error and a server that names another account
// all stay honest (never a false "verified").
import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter/foundation.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:motion_account/motion_account.dart';
import 'package:supabase_flutter/supabase_flutter.dart';

const _alice = '00000000-0000-4000-8000-000000000001';
const _bob = '00000000-0000-4000-8000-000000000002';

String _session(String id) => jsonEncode({
  'access_token': 'session-of-$id',
  'refresh_token': 'synthetic-refresh',
  'token_type': 'bearer',
  'expires_at': 4102444800,
  'expires_in': 3600,
  'user': {
    'id': id,
    'aud': 'authenticated',
    'created_at': '2026-09-24T00:00:00Z',
    'app_metadata': <String, dynamic>{},
  },
});

http.Response _json(Object body, {int status = 200}) => http.Response(
  jsonEncode(body),
  status,
  headers: {'content-type': 'application/json'},
);

http.Response _user(String id) => _json({
  'id': id,
  'aud': 'authenticated',
  'created_at': '2026-09-24T00:00:00Z',
  'app_metadata': <String, dynamic>{},
});

class _Fixture {
  _Fixture._();

  /// What the synthetic server answers to the server-side user check.
  Future<http.Response> Function() userCheck = () async => _user(_alice);
  var userChecks = 0;
  final phases = <MotionIdentityPhase>[];
  late final SupabaseClient client;
  late final MockClient _http;
  late final MotionAccountRuntime runtime;

  static Future<_Fixture> boot({bool signedIn = true}) async {
    final f = _Fixture._();
    f._http = MockClient((request) async {
      if (request.url.path.endsWith('/user')) {
        f.userChecks++;
        return f.userCheck();
      }
      throw StateError('Unexpected synthetic request: ${request.url.path}');
    });
    f.client = SupabaseClient(
      'https://motion.example.invalid',
      'public-test-key',
      authOptions: const AuthClientOptions(autoRefreshToken: false),
      httpClient: f._http,
    );
    f.runtime = MotionAccountRuntime.forTesting(
      client: f.client,
      app: MotionApp.ostinato,
      onDeletedAccount: (_) async {},
    );
    addTearDown(() async {
      f.runtime.dispose();
      await f.client.dispose();
      f._http.close();
    });
    if (signedIn) {
      await f.client.auth.setInitialSession(_session(_alice));
      await f.until(() => f.runtime.isCurrentSessionVerified);
    }
    f.runtime.phase.addListener(() => f.phases.add(f.runtime.phase.value));
    return f;
  }

  /// Waits for [condition] (checked on every identity change), at most 3 s.
  Future<void> until(bool Function() condition) async {
    if (condition()) return;
    final done = Completer<void>();
    void check() {
      if (!done.isCompleted && condition()) done.complete();
    }

    final changes = Listenable.merge([
      runtime.phase,
      runtime.identityVerification,
    ]);
    changes.addListener(check);
    try {
      await done.future.timeout(const Duration(seconds: 3));
    } finally {
      changes.removeListener(check);
    }
  }

  /// The error supabase_flutter publishes for a failed deep-link exchange.
  Future<void> flowError(Object error) async {
    // ignore: invalid_use_of_internal_member
    client.auth.notifyException(error, StackTrace.current);
    // The stream delivers asynchronously; let the runtime handle it.
    await Future<void>.delayed(Duration.zero);
    await Future<void>.delayed(Duration.zero);
  }
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  test(
    '1. flow error with a verified session keeps the account open',
    () async {
      final f = await _Fixture.boot();
      await f.flowError(
        const AuthApiException('invalid flow state', statusCode: '400'),
      );
      await f.until(
        () =>
            f.runtime.phase.value == MotionIdentityPhase.verified &&
            f.runtime.isCurrentSessionVerified,
      );
      expect(f.phases, isNot(contains(MotionIdentityPhase.unavailable)));
      expect(f.runtime.userId.value, _alice);
      expect(f.client.auth.currentUser?.id, _alice);
    },
  );

  test('2. missing PKCE verifier error keeps the account open', () async {
    final f = await _Fixture.boot();
    // The exact error the SDK throws when the code verifier is not in storage.
    await f.flowError(
      const AuthException('Code verifier could not be found in local storage.'),
    );
    await f.until(
      () =>
          f.runtime.phase.value == MotionIdentityPhase.verified &&
          f.runtime.isCurrentSessionVerified,
    );
    expect(f.phases, isNot(contains(MotionIdentityPhase.unavailable)));
    expect(f.runtime.userId.value, _alice);
  });

  test(
    '3. flow error while the server answers 5xx stays honestly unavailable',
    () async {
      final f = await _Fixture.boot();
      f.userCheck = () async => _json({'message': 'down'}, status: 503);
      await f.flowError(const AuthException('exchange failed'));
      await f.until(
        () => f.runtime.phase.value == MotionIdentityPhase.unavailable,
      );
      expect(f.runtime.isCurrentSessionVerified, isFalse);
      expect(f.runtime.userId.value, isNull);
    },
  );

  test(
    '4. a non-auth stream error keeps the old unavailable behaviour',
    () async {
      final f = await _Fixture.boot();
      final checksBefore = f.userChecks;
      await f.flowError(StateError('synthetic stream failure'));
      expect(f.runtime.phase.value, MotionIdentityPhase.unavailable);
      expect(f.runtime.isCurrentSessionVerified, isFalse);
      expect(f.userChecks, checksBefore); // the old path asks no server
    },
  );

  test('5. flow error on a signed-out device stays signed out', () async {
    final f = await _Fixture.boot(signedIn: false);
    expect(f.runtime.phase.value, MotionIdentityPhase.signedOut);
    await f.flowError(const AuthException('exchange failed'));
    expect(f.runtime.phase.value, MotionIdentityPhase.signedOut);
    expect(f.runtime.userId.value, isNull);
    expect(f.userChecks, 0);
  });

  test(
    '6. a retryable (network) auth error keeps the old unavailable behaviour',
    () async {
      final f = await _Fixture.boot();
      final checksBefore = f.userChecks;
      await f.flowError(AuthRetryableFetchException(message: 'offline'));
      expect(f.runtime.phase.value, MotionIdentityPhase.unavailable);
      expect(f.runtime.isCurrentSessionVerified, isFalse);
      expect(f.userChecks, checksBefore);
    },
  );

  test(
    '7. flow error while the server names another account never verifies it',
    () async {
      final f = await _Fixture.boot();
      f.userCheck = () async => _user(_bob);
      await f.flowError(const AuthException('exchange failed'));
      await f.until(
        () => f.runtime.phase.value == MotionIdentityPhase.unavailable,
      );
      expect(f.runtime.isCurrentSessionVerified, isFalse);
      expect(f.runtime.userId.value, isNot(_bob));
      expect(f.runtime.userId.value, isNull);
    },
  );

  test(
    '8. flow error while the network fails stays honestly unavailable',
    () async {
      final f = await _Fixture.boot();
      f.userCheck = () async =>
          throw const SocketException('synthetic offline');
      await f.flowError(const AuthException('exchange failed'));
      await f.until(
        () => f.runtime.phase.value == MotionIdentityPhase.unavailable,
      );
      expect(f.runtime.isCurrentSessionVerified, isFalse);
      expect(f.runtime.userId.value, isNull);
    },
  );
}
