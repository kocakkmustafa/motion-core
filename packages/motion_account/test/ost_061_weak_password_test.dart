// OST-061: a refused (weak or leaked) password gets its own message.
// Synthetic data only.
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:motion_account/motion_account.dart';
import 'package:supabase_flutter/supabase_flutter.dart';

const _weakText =
    "This password can't be used. It is too short or too easy to guess, "
    'or it has appeared in a known data leak. Choose a different password.';
const _failedText =
    'Could not complete the request. Check your details and connection, '
    'then retry.';
const _raw = 'RAW-SERVER-TEXT-061';

final _errors = <String, Object>{
  'AuthWeakPasswordException': AuthWeakPasswordException(
    message: _raw,
    statusCode: '422',
    reasons: ['pwned'],
  ),
  'AuthApiException weak_password': AuthApiException(
    _raw,
    statusCode: '422',
    code: 'weak_password',
  ),
  'AuthException weak_password': const AuthException(
    _raw,
    statusCode: '422',
    code: 'weak_password',
  ),
};

void main() {
  for (final entry in _errors.entries) {
    group(entry.key, () {
      testWidgets('sign-up shows the weak password text', (tester) async {
        final account = _Account(entry.value);
        await _pump(tester, account, recovering: false);
        await _signUp(tester);
        expect(account.signUpCalls, 1);
        expect(find.text(_weakText), findsOneWidget);
        expect(find.text(_failedText), findsNothing);
        expect(find.textContaining(_raw), findsNothing);
      });

      testWidgets('save new password shows the weak password text', (
        tester,
      ) async {
        final account = _Account(entry.value);
        await _pump(tester, account, recovering: true);
        await _savePassword(tester);
        expect(account.updateCalls, 1);
        expect(find.text(_weakText), findsOneWidget);
        expect(find.text(_failedText), findsNothing);
        expect(find.textContaining(_raw), findsNothing);
      });
    });
  }

  group('other auth errors', () {
    final other = AuthApiException(
      _raw,
      statusCode: '400',
      code: 'invalid_credentials',
    );

    testWidgets('sign-up still shows the generic failure', (tester) async {
      final account = _Account(other);
      await _pump(tester, account, recovering: false);
      await _signUp(tester);
      expect(account.signUpCalls, 1);
      expect(find.text(_failedText), findsOneWidget);
      expect(find.text(_weakText), findsNothing);
      expect(find.textContaining(_raw), findsNothing);
    });

    testWidgets('save new password still shows the generic failure', (
      tester,
    ) async {
      final account = _Account(other);
      await _pump(tester, account, recovering: true);
      await _savePassword(tester);
      expect(account.updateCalls, 1);
      expect(find.text(_failedText), findsOneWidget);
      expect(find.text(_weakText), findsNothing);
      expect(find.textContaining(_raw), findsNothing);
    });
  });
}

Future<void> _pump(
  WidgetTester tester,
  _Account account, {
  required bool recovering,
}) async {
  tester.view.physicalSize = const Size(1200, 2400);
  tester.view.devicePixelRatio = 1;
  addTearDown(tester.view.reset);
  await tester.pumpWidget(
    MaterialApp(
      locale: const Locale('en'),
      home: MotionAccountPage(
        account: account,
        initialPasswordRecovery: recovering,
        membershipAvailable: false,
        countryCode: 'DE',
        storefrontCountry: () async => null,
        storeAgeSignal: () async => null,
        clock: () => DateTime(2026, 10, 21),
        clearLocalData: (_) async {},
      ),
    ),
  );
}

Future<void> _savePassword(WidgetTester tester) async {
  await tester.enterText(
    find.widgetWithText(TextField, 'New password'),
    'long-enough',
  );
  await tester.tap(find.widgetWithText(FilledButton, 'Save password'));
  await tester.pumpAndSettle();
}

Future<void> _signUp(WidgetTester tester) async {
  await tester.enterText(
    find.widgetWithText(TextField, 'Email'),
    'teen@example.invalid',
  );
  await tester.enterText(
    find.widgetWithText(TextField, 'Password'),
    'long-enough',
  );
  await tester.tap(find.text('Create a new account'));
  await tester.pump();
  await tester.tap(find.byKey(const ValueKey('motion-birth-year')));
  await tester.pumpAndSettle();
  await tester.scrollUntilVisible(
    find.text('1990').last,
    200,
    scrollable: find.byType(Scrollable).last,
  );
  await tester.tap(find.text('1990').last);
  await tester.pumpAndSettle();
  await tester.tap(find.byKey(const ValueKey('motion-birth-month')));
  await tester.pumpAndSettle();
  await tester.tap(find.text('03').last);
  await tester.pumpAndSettle();
  await tester.tap(find.widgetWithText(FilledButton, 'Create account'));
  await tester.pumpAndSettle();
}

class _Account implements MotionAccountClient {
  _Account(this.error);

  final Object error;
  int signUpCalls = 0;
  int updateCalls = 0;

  @override
  SupabaseClient get supabase => const _Supabase();

  @override
  MotionApp get app => MotionApp.lissom;

  @override
  String get emailRedirectTo => 'com.yulalab.lissom://auth/callback';

  @override
  User? get currentUser => null;

  @override
  Stream<AuthState> get authChanges => const Stream<AuthState>.empty();

  @override
  Future<AuthResponse> signUpWithAge({
    required String email,
    required String password,
    required MotionAgeDeclaration age,
  }) async {
    signUpCalls++;
    throw error;
  }

  @override
  Future<UserResponse> updatePassword(String password) async {
    updateCalls++;
    throw error;
  }

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

class _Supabase implements SupabaseClient {
  const _Supabase();

  @override
  GoTrueClient get auth => const _Auth();

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

class _Auth implements GoTrueClient {
  const _Auth();

  @override
  Session? get currentSession => null;

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}
