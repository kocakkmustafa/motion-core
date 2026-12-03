// OST-204: the server may add an optional `recommendedMinVersion` field to the
// 200 answer of motion-check-membership. The membership client reads the
// answer key by key (`active`, `anyActive`) and must ignore anything else:
// the frozen apps pin Core revisions with this same parsing block (read-only
// check: motion_account_client.dart, the block after `final result =
// response.data`, identical in 5b15308, 4145a04 and main), so an additive
// field cannot break them. This test pins the behaviour of the current client.
import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:motion_account/motion_account.dart';
import 'package:supabase_flutter/supabase_flutter.dart';

const _alice = '00000000-0000-4000-8000-0000000000a1';

String _session() => jsonEncode({
  'access_token': 'alice-token',
  'token_type': 'bearer',
  'user': {
    'id': _alice,
    'aud': 'authenticated',
    'created_at': '2026-09-24T00:00:00Z',
    'app_metadata': <String, dynamic>{},
  },
});

Future<MotionAccountClient> _client(Map<String, Object?> answer) async {
  final client = SupabaseClient(
    'https://motion.example.invalid',
    'public-test-key',
    authOptions: const AuthClientOptions(autoRefreshToken: false),
    httpClient: MockClient(
      (request) async => http.Response(
        jsonEncode(answer),
        200,
        headers: {'content-type': 'application/json'},
      ),
    ),
  );
  await client.auth.setInitialSession(_session());
  return MotionAccountClient(
    supabase: client,
    app: MotionApp.ostinato,
    emailRedirectTo: 'com.yulalab.ostinato://auth/callback',
  );
}

void main() {
  test('an additive recommendedMinVersion field is ignored', () async {
    final account = await _client({
      'active': true,
      'anyActive': true,
      'motionPlusTrialAvailable': false,
      'recommendedMinVersion': {'ios': '2.0.0', 'android': '2.1.3'},
    });
    final status = await account.membershipStatus();
    expect(status.active, isTrue);
    expect(status.anyActive, isTrue);
    account.supabase.dispose();
  });

  test('unknown extra fields of any shape never change the answer', () async {
    final account = await _client({
      'active': false,
      'anyActive': false,
      'motionPlusTrialAvailable': true,
      'recommendedMinVersion': 'not-an-object',
      'somethingElse': [1, 2, 3],
    });
    final status = await account.membershipStatus();
    expect(status.active, isFalse);
    expect(status.anyActive, isFalse);
    account.supabase.dispose();
  });
}
