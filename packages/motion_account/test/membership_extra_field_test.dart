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

  // ---- The accessor (OST-204 / for OST-205): additive model field. ----

  Future<MotionMembershipStatus> statusOf(Map<String, Object?> extra) async {
    final account = await _client({
      'active': true,
      'anyActive': true,
      'motionPlusTrialAvailable': false,
      ...extra,
    });
    final status = await account.membershipStatus();
    account.supabase.dispose();
    return status;
  }

  test('the status carries a valid recommendedMinVersion', () async {
    final both = await statusOf({
      'recommendedMinVersion': {'ios': '2.0.0', 'android': '2.1.3'},
    });
    expect(both.recommendedMinVersion?.ios, '2.0.0');
    expect(both.recommendedMinVersion?.android, '2.1.3');
    final one = await statusOf({
      'recommendedMinVersion': {'android': '3.0.0'},
    });
    expect(one.recommendedMinVersion?.ios, isNull);
    expect(one.recommendedMinVersion?.android, '3.0.0');
  });

  test('absent or malformed means null and never spoils the answer', () async {
    for (final extra in <Map<String, Object?>>[
      {},
      {'recommendedMinVersion': null},
      {'recommendedMinVersion': 'x'},
      {'recommendedMinVersion': <Object?>[]},
      {'recommendedMinVersion': <String, Object?>{}},
      {
        'recommendedMinVersion': {'ios': '2.0'},
      },
      {
        'recommendedMinVersion': {'ios': '2.0.0+5'},
      },
      // Same set as the server's check: no leading zero, at most four digits,
      // no line break (Dart's `$` matches only at the end of the input).
      {
        'recommendedMinVersion': {'ios': '01.0.0'},
      },
      {
        'recommendedMinVersion': {'ios': '12345.0.0'},
      },
      {
        'recommendedMinVersion': {'ios': '2.0.0\n'},
      },
      {
        'recommendedMinVersion': {'ios': ' 2.0.0'},
      },
      {
        'recommendedMinVersion': {'ios': 2},
      },
      {
        'recommendedMinVersion': {'ios': '2.0.0', 'android': 'bad'},
      },
    ]) {
      final status = await statusOf(extra);
      expect(status.recommendedMinVersion, isNull, reason: '$extra');
      expect(status.active, isTrue, reason: '$extra');
      expect(status.anyActive, isTrue, reason: '$extra');
    }
  });

  test('the existing constructors and fields keep their shape', () {
    const status = MotionMembershipStatus(active: true, anyActive: true);
    expect(status.recommendedMinVersion, isNull);
    final record = MotionMembershipRecord(
      userId: _alice,
      app: 'ostinato',
      active: true,
      anyActive: true,
      verifiedAt: DateTime.utc(2026, 12, 3),
    );
    expect(record.recommendedMinVersion, isNull);
    expect(record.toJson().containsKey('recommendedMinVersion'), isFalse);
  });

  Map<String, Object?> storedJson([Map<String, Object?> extra = const {}]) => {
    'userId': _alice,
    'app': 'ostinato',
    'active': true,
    'anyActive': true,
    'verifiedAt': '2026-12-03T00:00:00.000Z',
    ...extra,
  };

  test('the membership record keeps the value and reads old records', () {
    final record = MotionMembershipRecord(
      userId: _alice,
      app: 'ostinato',
      active: true,
      anyActive: true,
      verifiedAt: DateTime.utc(2026, 12, 3),
      recommendedMinVersion: const MotionRecommendedMinVersion(
        ios: '2.0.0',
        android: '2.1.3',
      ),
    );
    final json = record.toJson();
    expect(json['recommendedMinVersion'], {'ios': '2.0.0', 'android': '2.1.3'});
    final back = MotionMembershipRecord.fromJson(jsonDecode(jsonEncode(json)));
    expect(back?.recommendedMinVersion?.ios, '2.0.0');
    expect(back?.recommendedMinVersion?.android, '2.1.3');
    // A record written before the field existed.
    final old = MotionMembershipRecord.fromJson(storedJson());
    expect(old, isNotNull);
    expect(old!.recommendedMinVersion, isNull);
    // A malformed value costs the value, never the record.
    for (final bad in <Object?>[
      'x',
      7,
      <Object?>[],
      {'ios': '2.0'},
    ]) {
      final damaged = MotionMembershipRecord.fromJson(
        storedJson({'recommendedMinVersion': bad}),
      );
      expect(damaged, isNotNull, reason: '$bad');
      expect(damaged!.recommendedMinVersion, isNull, reason: '$bad');
      expect(damaged.active, isTrue);
    }
  });

  test('a record with the new field is read by the OLD reader', () {
    // The reader as it was before the field (copied from the previous
    // fromJson): it reads known keys only, so an extra key cannot crash it.
    Map<String, Object?>? oldRead(Object? json) {
      if (json is! Map) return null;
      final userId = json['userId'];
      final app = json['app'];
      final active = json['active'];
      final anyActive = json['anyActive'];
      final at = json['verifiedAt'];
      if (userId is! String ||
          userId.isEmpty ||
          app is! String ||
          active is! bool ||
          anyActive is! bool ||
          at is! String) {
        return null;
      }
      if (DateTime.tryParse(at) == null) return null;
      return {'userId': userId, 'active': active, 'anyActive': anyActive};
    }

    final written = MotionMembershipRecord(
      userId: _alice,
      app: 'ostinato',
      active: true,
      anyActive: true,
      verifiedAt: DateTime.utc(2026, 12, 3),
      recommendedMinVersion: const MotionRecommendedMinVersion(ios: '2.0.0'),
    ).toJson();
    expect(oldRead(jsonDecode(jsonEncode(written))), isNotNull);
  });

  test(
    'the cache serves the value fresh and from the next launch, offline',
    () async {
      var calls = 0;
      final store = MotionMemoryMembershipStore();
      final client = SupabaseClient(
        'https://motion.example.invalid',
        'public-test-key',
        authOptions: const AuthClientOptions(autoRefreshToken: false),
        httpClient: MockClient((request) async {
          calls++;
          return http.Response(
            jsonEncode({
              'active': true,
              'anyActive': true,
              'motionPlusTrialAvailable': false,
              'recommendedMinVersion': {'ios': '2.0.0', 'android': '2.1.3'},
            }),
            200,
            headers: {'content-type': 'application/json'},
          );
        }),
      );
      await client.auth.setInitialSession(_session());
      final account = MotionAccountClient(
        supabase: client,
        app: MotionApp.ostinato,
        emailRedirectTo: 'com.yulalab.ostinato://auth/callback',
        membershipCache: MotionMembershipCache(store: store),
      );
      final first = await account.membershipStatus();
      expect(first.recommendedMinVersion?.ios, '2.0.0');
      final second = await account.membershipStatus();
      expect(calls, 1, reason: 'the second read is served from the cache');
      expect(second.fromCache, isTrue);
      expect(second.recommendedMinVersion?.android, '2.1.3');
      // Next launch: a fresh client and cache over the same store, no network.
      final relaunched = MotionAccountClient(
        supabase: client,
        app: MotionApp.ostinato,
        emailRedirectTo: 'com.yulalab.ostinato://auth/callback',
        membershipCache: MotionMembershipCache(store: store),
      );
      final remembered = await relaunched.cachedMembershipStatus();
      expect(calls, 1, reason: 'no network call for the remembered answer');
      expect(remembered?.recommendedMinVersion?.ios, '2.0.0');
      expect(remembered?.recommendedMinVersion?.android, '2.1.3');
      client.dispose();
    },
  );
}
