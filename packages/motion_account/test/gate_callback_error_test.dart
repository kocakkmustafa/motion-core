// OST-059 (gate level): an auth/callback error on the auth stream must not
// show the "account unverified" blocker (Retry + continue-as-guest) for a
// signed-in user whose session the server still confirms. The runtime part is
// covered by runtime_callback_error_test.dart.
import 'dart:async';
import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:motion_account/motion_account.dart';
import 'package:supabase_flutter/supabase_flutter.dart';

const _alice = '00000000-0000-4000-8000-000000000001';

String _session() => jsonEncode({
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
});

http.Response _userOk() => http.Response(
  jsonEncode({
    'id': _alice,
    'aud': 'authenticated',
    'created_at': '2026-09-24T00:00:00Z',
    'app_metadata': <String, dynamic>{},
  }),
  200,
  headers: {'content-type': 'application/json'},
);

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  testWidgets(
    'callback AuthException with a verified session: no blocker, child stays',
    (tester) async {
      await tester.runAsync(() async {
        // Controls when the server answers the re-verification.
        var hold = Completer<void>();
        final httpClient = MockClient((request) async {
          if (request.url.path.endsWith('/user')) {
            await hold.future;
            return _userOk();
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

        hold.complete(); // first verification passes at once
        await client.auth.setInitialSession(_session());
        for (var i = 0; i < 100 && !runtime.isCurrentSessionVerified; i++) {
          await Future<void>.delayed(const Duration(milliseconds: 10));
        }
        expect(runtime.isCurrentSessionVerified, isTrue);

        await tester.pumpWidget(
          MotionIdentityGate(
            runtime: runtime,
            child: const Directionality(
              textDirection: TextDirection.ltr,
              child: Text('APP-CHILD'),
            ),
          ),
        );
        await tester.pump();
        expect(find.text('APP-CHILD'), findsOneWidget);

        // The re-verification after the stream error stays pending, so we can
        // look at the gate while it runs.
        hold = Completer<void>();
        // ignore: invalid_use_of_internal_member
        client.auth.notifyException(
          const AuthApiException('invalid flow state', statusCode: '400'),
          StackTrace.current,
        );
        await Future<void>.delayed(Duration.zero);
        await Future<void>.delayed(Duration.zero);
        await tester.pump();

        // While the server is checked: neutral "checking" state only, never the
        // failure text, Retry or the guest button.
        expect(find.byType(FilledButton), findsNothing);
        expect(find.byType(TextButton), findsNothing);

        hold.complete();
        for (var i = 0; i < 100 && !runtime.isCurrentSessionVerified; i++) {
          await Future<void>.delayed(const Duration(milliseconds: 10));
        }
        await tester.pump();
        expect(runtime.isCurrentSessionVerified, isTrue);
        expect(find.byType(FilledButton), findsNothing);
        expect(find.text('APP-CHILD'), findsOneWidget);
      });
    },
  );
}
