// The journey of a person with an app from the store, after the service moved
// on (O2-105). final_rehearsal.py copies this file into packages/motion_account
// of every released commit and runs it there: the client code is the old one,
// the database and the functions are those of this tree. It may use only what
// the oldest released client has.
//
//   REHEARSAL_PHASE=make  accounts are made (old database, before the upgrade)
//   REHEARSAL_PHASE=use   the same accounts and a new one (after the upgrade)
import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:motion_account/motion_account.dart';
import 'package:motion_entitlements/motion_entitlements.dart';
import 'package:supabase_flutter/supabase_flutter.dart';

const _api = 'http://127.0.0.1:55321';
const _mail = 'http://127.0.0.1:55324';
const _standIn = 'http://127.0.0.1:55399';
const _password = 'LocalOnly!Pass123';

String _need(String name) =>
    Platform.environment[name] ?? (throw StateError('$name is missing'));

final _anonKey = _need('MOTION_LOCAL_ANON_KEY');
final _serviceKey = _need('MOTION_LOCAL_SERVICE_ROLE_KEY');
final _app = MotionApp.values.byName(_need('REHEARSAL_APP'));
final _stateFile = File(_need('REHEARSAL_STATE'));

MotionAccountClient _client({String url = _api, MotionApp? app}) =>
    MotionAccountClient(
      supabase: SupabaseClient(
        url,
        _anonKey,
        authOptions: const AuthClientOptions(
          authFlowType: AuthFlowType.implicit,
          autoRefreshToken: false,
        ),
      ),
      app: app ?? _app,
      emailRedirectTo: 'com.yulalab.${(app ?? _app).name}://auth/callback',
    );

MotionAgeDeclaration _age(int years) => MotionAgeDeclaration(
  birthYear: DateTime.now().year - years,
  birthMonth: 1,
  countryCode: 'DE',
  policyVersion: MotionAgePolicy.version,
);

int _count = 0;
String _address(String who) =>
    'rehearsal-$who-${DateTime.now().microsecondsSinceEpoch}-${_count++}'
    '@example.invalid';

/// Sign-up, the link of the mail, sign-in: all with the released client.
Future<({MotionAccountClient client, String id, String email})> _newAccount(
  String who, {
  MotionAgeDeclaration? age,
}) async {
  final client = _client();
  final email = _address(who);
  final made = age == null
      ? await client.signUp(email: email, password: _password)
      : await client.signUpWithAge(email: email, password: _password, age: age);
  expect(made.session, isNull, reason: 'no session before the mail link');
  final request = http.Request('GET', await _confirmation(email))
    ..followRedirects = false;
  final answer = await http.Response.fromStream(await request.send());
  expect(answer.statusCode, 303);
  final signedIn = await client.signIn(email: email, password: _password);
  return (client: client, id: signedIn.user!.id, email: email);
}

Future<Uri> _confirmation(String email) async {
  for (var attempt = 0; attempt < 20; attempt++) {
    final list = await http.get(
      Uri.parse(
        '$_mail/api/v1/search?query=${Uri.encodeComponent('to:$email')}',
      ),
    );
    final messages = (jsonDecode(list.body) as Map)['messages'] as List? ?? [];
    if (messages.isNotEmpty) {
      final id = (messages.first as Map)['ID'];
      final mail = await http.get(Uri.parse('$_mail/api/v1/message/$id'));
      final text = (jsonDecode(mail.body) as Map)['Text'] as String;
      final link = Uri.parse(
        RegExp(r'https?://\S+/auth/v1/verify\?\S+').firstMatch(text)!.group(0)!,
      );
      // The same local server, whatever host name the mail uses.
      return link.replace(scheme: 'http', host: '127.0.0.1', port: 55321);
    }
    await Future<void>.delayed(const Duration(milliseconds: 500));
  }
  throw StateError('the confirmation mail did not arrive');
}

/// What only the server may do: the row that a store message would write.
Future<List<dynamic>> _asServer(
  String method,
  String path, [
  Object? body,
]) async {
  final request = http.Request(method, Uri.parse('$_api/rest/v1/$path'))
    ..headers.addAll({
      'apikey': _serviceKey,
      'Authorization': 'Bearer $_serviceKey',
      'Content-Type': 'application/json',
      'Prefer': 'return=representation',
    });
  if (body != null) request.body = jsonEncode(body);
  final answer = await http.Response.fromStream(await request.send());
  expect(answer.statusCode, lessThan(300), reason: '$method $path');
  return jsonDecode(answer.body) as List<dynamic>;
}

String _now([Duration ahead = Duration.zero]) =>
    DateTime.now().toUtc().add(ahead).toIso8601String();

Future<void> _seesNothing(Future<List<dynamic>> Function() read) async {
  try {
    expect(await read(), isEmpty);
  } on PostgrestException catch (error) {
    expect(error.code, '42501', reason: 'permission denied is fine too');
  }
}

final _denied = throwsA(
  isA<PostgrestException>().having((e) => e.code, 'code', '42501'),
);

void main() {
  if (_need('REHEARSAL_PHASE') == 'make') {
    test('accounts are made', () async {
      final member = await _newAccount('member', age: _age(34));
      await member.client.saveDisplayName('Before');
      final plain = await _newAccount('plain');
      final teen = await _newAccount('teen', age: _age(14));
      await _asServer('POST', 'motion_entitlements', {
        'user_id': member.id,
        'app_id': _app.name,
        'store': 'google',
        'product_id': '${_app.name}_individual',
        'original_transaction_id': 'buy_${member.id}_1',
        'state': 'active',
        'expires_at': _now(const Duration(days: 30)),
        'verified_at': _now(),
      });
      await _asServer('POST', 'motion_trial_ledger', {
        'user_id': member.id,
        'store': 'google',
        'app_id': _app.name,
        'original_transaction_id': 'buy_${member.id}_0',
      });
      _stateFile.writeAsStringSync(
        jsonEncode({
          'memberId': member.id,
          'memberEmail': member.email,
          'memberRefresh':
              member.client.supabase.auth.currentSession!.refreshToken,
          'plainEmail': plain.email,
          'teenId': teen.id,
          'teenEmail': teen.email,
        }),
      );
    });
    return;
  }

  final state = jsonDecode(_stateFile.readAsStringSync()) as Map;
  final memberId = state['memberId'] as String;

  Future<MotionAccountClient> signedIn(
    String key, {
    String url = _api,
    MotionApp? app,
  }) async {
    final client = _client(url: url, app: app);
    await client.signIn(email: state[key] as String, password: _password);
    return client;
  }

  test('an older account keeps its session, name and age', () async {
    final client = _client();
    // The phone was never signed out: only its stored session is used.
    await client.supabase.auth.setSession(state['memberRefresh'] as String);
    expect(client.currentUser?.id, memberId);
    expect((await client.loadProfile())?['display_name'], 'Before');
    await client.saveDisplayName('After');
    expect((await client.loadProfile())?['display_name'], 'After');
    final age = await client.ageStatus();
    expect(age.bandOn(DateTime.now()), MotionAgeBand.adult);
    expect(age.restrictedOn(DateTime.now()), isFalse);
  });

  test('a purchase made before still counts, for its own app', () async {
    // The usual case: the last answer of the store is old, it is asked again.
    final asked = DateTime.now().toUtc();
    final row = 'motion_entitlements?user_id=eq.$memberId';
    final rows = await _asServer('PATCH', row, {
      'verified_at': _now(const Duration(hours: -2)),
    });
    expect(rows, hasLength(1), reason: 'the row survived the upgrade');
    final phone = await signedIn('memberEmail', url: _standIn);
    final here = await phone.membershipStatus();
    expect((here.active, here.anyActive), (true, true));
    final after = (await _asServer('GET', row)).single as Map;
    expect(after['state'], 'active');
    expect(
      DateTime.parse(after['verified_at'] as String)
          .isAfter(asked.subtract(const Duration(minutes: 1))),
      isTrue,
      reason: 'the store was asked again',
    );
    final other = await signedIn(
      'memberEmail',
      url: _standIn,
      app: _app == MotionApp.choreia ? MotionApp.gravita : MotionApp.choreia,
    );
    final there = await other.membershipStatus();
    expect((there.active, there.anyActive), (false, true));
  });

  test('a trial used before stays used', () async {
    final client = await signedIn('memberEmail', url: _standIn);
    // The released gate reads this row itself and hides a refusal.
    final own = await client.supabase
        .from('motion_trial_ledger')
        .select('user_id')
        .eq('user_id', memberId);
    expect(own, hasLength(1));
    final gate = SupabaseMotionTrialGate(
      supabase: client.supabase,
      appId: _app.name,
      appTransactionId: () async => 'made-up',
    );
    expect(await gate.motionPlusTrialAvailable(), isFalse);
    expect(
      await gate.appleIntroductoryOfferDenial(
        'com.yulalab.${_app.name}.motionplus.monthly',
      ),
      isNotNull,
      reason: 'the service signs the denial and the client accepts it',
    );
  });

  test('an older account states its age once', () async {
    final client = await signedIn('plainEmail');
    expect((await client.ageStatus()).declared, isFalse);
    await expectLater(
      client.recordAgeDeclaration(_age(9)),
      throwsA(isA<PostgrestException>().having((e) => e.code, 'code', 'P0013')),
    );
    expect(await client.recordAgeDeclaration(_age(34)), MotionAgeBand.adult);
    await expectLater(
      client.recordAgeDeclaration(_age(34)),
      throwsA(isA<PostgrestException>().having((e) => e.code, 'code', '23505')),
    );
    expect((await client.ageStatus()).declared, isTrue);
  });

  test('an older teenager asks a parent, the parent approves', () async {
    final client = await signedIn('teenEmail', url: _standIn);
    expect((await client.ageStatus()).restrictedOn(DateTime.now()), isTrue);
    final parent = _address('parent');
    await client.requestParentalConsent(parentEmail: parent, locale: 'de');
    expect((await client.ageStatus()).consent, MotionParentalConsent.pending);
    await expectLater(
      client.requestParentalConsent(parentEmail: parent, locale: 'de'),
      throwsA(
        isA<MotionConsentRequestRefused>().having(
          (e) => e.reason,
          'reason',
          MotionConsentRequestError.tooSoon,
        ),
      ),
    );
    final link = await http.get(
      Uri.parse(
        '$_standIn/stand-in/parent-link?to=${Uri.encodeComponent(parent)}',
      ),
    );
    expect(link.statusCode, 200, reason: 'one mail reached the parent');
    final decided = await http.post(
      Uri.parse('$_standIn/functions/v1/motion-parental-consent'),
      headers: {'Content-Type': 'application/json'},
      body: jsonEncode({
        'action': 'decide',
        'token': link.body,
        'decision': 'approve',
      }),
    );
    expect(decided.statusCode, 200);
    final after = await client.ageStatus();
    expect(after.consent, MotionParentalConsent.approved);
    expect(after.restrictedOn(DateTime.now()), isFalse);
  });

  test('a new account buys, another account cannot take it', () async {
    final buyer = await _newAccount('buyer', age: _age(34));
    final before = await buyer.client.membershipStatus();
    expect((before.active, before.anyActive), (false, false));

    final evidence = StorePurchaseEvidence(
      platform: StorePlatform.android,
      originatingAppId: _app.name,
      productId: '${_app.name}_individual',
      verificationData:
          'buy_${buyer.id}_${DateTime.now().microsecondsSinceEpoch}',
    );
    final shop = _client(url: _standIn);
    await shop.signIn(email: buyer.email, password: _password);
    final bought = await SupabasePurchaseServerAdapter(shop.supabase)
        .verify(evidence);
    expect(bought, isNotNull, reason: 'the client accepts the answer');
    expect(
      bought!.grantsAccessAt(
        DateTime.now().toUtc().add(const Duration(seconds: 5)),
        userId: buyer.id,
        appId: _app.name,
      ),
      isTrue,
    );
    final after = await buyer.client.membershipStatus();
    expect((after.active, after.anyActive), (true, true));

    final thief = await signedIn('plainEmail', url: _standIn);
    await expectLater(
      SupabasePurchaseServerAdapter(thief.supabase).verify(evidence),
      throwsA(
        isA<FunctionException>().having(
          (e) => e.status,
          'status',
          anyOf(403, 409),
        ),
      ),
    );
    expect((await thief.membershipStatus()).active, isFalse);
  });

  test('no account reaches another one, no stranger reaches any', () async {
    final other = (await signedIn('plainEmail')).supabase;
    final stranger = _client().supabase;
    final teenId = state['teenId'] as String;
    for (final (table, column, owner) in [
      ('motion_profiles', 'user_id', memberId),
      ('motion_entitlements', 'app_id', memberId),
      ('motion_age_declarations', 'country', memberId),
      ('motion_parental_consents', 'status', teenId),
      ('motion_trial_ledger', 'user_id', memberId),
    ]) {
      expect(
        await _asServer('GET', '$table?user_id=eq.$owner&select=$column'),
        hasLength(1),
        reason: '$table has a row that must stay hidden',
      );
      // Without a filter: whatever comes back must be the reader's own.
      await _seesNothing(() => stranger.from(table).select(column));
      if (table == 'motion_profiles' || table == 'motion_age_declarations') {
        final rows = await other.from(table).select('user_id');
        expect(
          rows.map((row) => row['user_id']).toSet().difference({
            other.auth.currentUser!.id,
          }),
          isEmpty,
          reason: table,
        );
      } else {
        await _seesNothing(() => other.from(table).select(column));
      }
    }
    await expectLater(
      other.from('motion_profiles').upsert({'user_id': memberId}),
      _denied,
    );
    await expectLater(
      other.from('motion_entitlements').insert({
        'user_id': other.auth.currentUser!.id,
        'app_id': _app.name,
        'store': 'google',
        'product_id': '${_app.name}_individual',
        'original_transaction_id': 'made-up',
        'state': 'active',
        'expires_at': _now(const Duration(days: 30)),
        'verified_at': _now(),
      }),
      _denied,
    );
  });

  test('deletion is confirmed and ends every session', () async {
    final client = await signedIn('memberEmail');
    final secondPhone = await signedIn('memberEmail');
    final stranger = _client().supabase;
    Future<Object?> receipt() => stranger.rpc(
      'motion_was_account_deleted',
      params: {'p_user_id': memberId},
    );
    expect(await receipt(), isFalse);
    String? cleaned;
    await client.deleteCommonAccount(
      afterRemoteDelete: (id) async => cleaned = id,
    );
    expect(cleaned, memberId);
    expect(client.currentUser, isNull);
    expect(await receipt(), isTrue);
    await expectLater(
      secondPhone.membershipStatus(),
      throwsA(isA<FunctionException>().having((e) => e.status, 'status', 401)),
    );
    await expectLater(signedIn('memberEmail'), throwsA(isA<AuthException>()));
    expect(
      await _asServer(
        'GET',
        'motion_entitlements?user_id=eq.$memberId&select=state',
      ),
      isEmpty,
    );
  });
}
