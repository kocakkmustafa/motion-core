import 'dart:async';
import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:motion_entitlements/motion_entitlements.dart';
import 'package:supabase_flutter/supabase_flutter.dart';

// O2-046: the question before a new purchase.
const _userId = '01234567-89ab-cdef-0123-456789abcdef';

String _session() {
  final expiry = DateTime.now().millisecondsSinceEpoch ~/ 1000 + 3600;
  String part(Object value) =>
      base64Url.encode(utf8.encode(jsonEncode(value))).replaceAll('=', '');
  return jsonEncode({
    'access_token':
        '${part({'alg': 'HS256'})}.${part({'sub': _userId, 'exp': expiry})}.c2ln',
    'refresh_token': 'refresh',
    'token_type': 'bearer',
    'expires_in': 3600,
    'expires_at': expiry,
    'user': {
      'id': _userId,
      'aud': 'authenticated',
      'app_metadata': <String, dynamic>{},
      'user_metadata': <String, dynamic>{},
      'created_at': '2026-01-01T00:00:00Z',
    },
  });
}

void main() {
  Future<NewPurchasePermission> ask(
    http.Response Function() answer, {
    bool signedIn = true,
    List<Map<String, dynamic>>? sent,
    Future<void> Function(SupabaseClient client)? meanwhile,
  }) async {
    late final SupabaseClient client;
    client = SupabaseClient(
      'https://example.supabase.co',
      'publishable',
      httpClient: MockClient((request) async {
        if (!request.url.path.endsWith('/motion-check-membership')) {
          return http.Response('', 204);
        }
        sent?.add(jsonDecode(request.body) as Map<String, dynamic>);
        await meanwhile?.call(client);
        return answer();
      }),
      authOptions: const AuthClientOptions(autoRefreshToken: false),
    );
    addTearDown(client.dispose);
    if (signedIn) await client.auth.setInitialSession(_session());
    return SupabaseNewPurchaseCheck(
      supabase: client,
      appId: 'ostinato',
      timeout: const Duration(milliseconds: 500),
    ).newPurchasePermission();
  }

  http.Response json(Object? body, [int status = 200]) => http.Response(
    jsonEncode(body),
    status,
    headers: {'content-type': 'application/json'},
  );
  const membership = {'active': false, 'anyActive': false};

  test('asks for the own app and says that it is about a purchase', () async {
    final sent = <Map<String, dynamic>>[];
    await ask(() => json(membership), sent: sent);
    expect(sent, [
      {'appId': 'ostinato', 'newPurchase': true},
    ]);
  });

  test('a server that does not know the question has no rule', () async {
    expect(await ask(() => json(membership)), NewPurchasePermission.allowed);
  });

  for (final (value, expected) in [
    ('allowed', NewPurchasePermission.allowed),
    ('age_required', NewPurchasePermission.ageRequired),
    ('unavailable', NewPurchasePermission.unknown),
    ('something new', NewPurchasePermission.unknown),
    (null, NewPurchasePermission.unknown),
    (true, NewPurchasePermission.unknown),
  ]) {
    test('the answer $value means ${expected.name}', () async {
      expect(
        await ask(() => json({...membership, 'newPurchase': value})),
        expected,
      );
    });
  }

  test('no session, a failure or an odd answer allows nothing', () async {
    final sent = <Map<String, dynamic>>[];
    expect(
      await ask(() => json(membership), signedIn: false, sent: sent),
      NewPurchasePermission.unknown,
    );
    expect(sent, isEmpty);
    expect(
      await ask(() => json({'error': 'membership_unavailable'}, 503)),
      NewPurchasePermission.unknown,
    );
    expect(await ask(() => json([])), NewPurchasePermission.unknown);
    expect(
      await ask(() => throw http.ClientException('offline')),
      NewPurchasePermission.unknown,
    );
  });

  test('a stalled answer is unknown', () async {
    expect(
      await ask(
        () => json(membership),
        meanwhile: (_) => Completer<void>().future,
      ),
      NewPurchasePermission.unknown,
    );
  });

  test('an answer for an account that signed out is dropped', () async {
    expect(
      await ask(
        () => json(membership),
        meanwhile: (client) => client.auth.signOut(scope: SignOutScope.local),
      ),
      NewPurchasePermission.unknown,
    );
  });
}
