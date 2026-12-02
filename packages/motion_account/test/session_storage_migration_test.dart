// OST-058: opt-in session storage seam + pure-Dart migration helper.
//
// No platform code here: both stores are in-memory fakes. The fake session
// value is a sentinel; no test, log line or error text may ever contain it.
import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:motion_account/motion_account.dart';
import 'package:supabase_flutter/supabase_flutter.dart';

const _sentinel = 'SENTINEL-TOKEN-0f3a9c';

String _session({String access = _sentinel}) => jsonEncode({
  'access_token': access,
  'refresh_token': 'SENTINEL-REFRESH-77be',
  'expires_in': 3600,
  'token_type': 'bearer',
});

class _FakeStorage extends LocalStorage {
  _FakeStorage([this.value]);

  String? value;
  int initializeCalls = 0;
  int persistCalls = 0;
  int removeCalls = 0;
  Object? failInitialize;
  Object? failRead;
  Object? failPersist;
  Object? failRemove;

  /// When true, persist succeeds but stores something else (read-back differs).
  bool corruptOnPersist = false;

  @override
  Future<void> initialize() async {
    initializeCalls++;
    if (failInitialize != null) throw failInitialize!;
  }

  @override
  Future<bool> hasAccessToken() async {
    if (failRead != null) throw failRead!;
    return value != null;
  }

  @override
  Future<String?> accessToken() async {
    if (failRead != null) throw failRead!;
    return value;
  }

  @override
  Future<void> persistSession(String persistSessionString) async {
    persistCalls++;
    if (failPersist != null) throw failPersist!;
    value = corruptOnPersist ? 'something-else' : persistSessionString;
  }

  @override
  Future<void> removePersistedSession() async {
    removeCalls++;
    if (failRemove != null) throw failRemove!;
    value = null;
  }
}

void main() {
  group('backward compatibility', () {
    test('no sessionStorage: Supabase keeps its own default storage', () {
      final options = motionAuthOptions(
        redirect: Uri.parse('com.yulalab.ostinato://auth/callback'),
      );
      expect(options.localStorage, isNull);
      expect(options.authFlowType, AuthFlowType.pkce);
    });

    test('sessionStorage given: it is the only thing that changes', () {
      final storage = _FakeStorage();
      final options = motionAuthOptions(
        redirect: Uri.parse('com.yulalab.ostinato://auth/callback'),
        sessionStorage: storage,
      );
      expect(identical(options.localStorage, storage), isTrue);
      expect(options.authFlowType, AuthFlowType.pkce);
    });

    test('initialize still takes the old named arguments only', () async {
      // The pre-OST-058 call shape must keep compiling and validating.
      await expectLater(
        MotionAccountRuntime.initialize(
          url: 'http://motion.example.invalid',
          publishableKey: 'public-test-key',
          app: MotionApp.ostinato,
          emailRedirectTo: 'com.yulalab.ostinato://auth/callback',
          onDeletedAccount: (_) async {},
          localAccountIds: () async => const <String>[],
        ),
        throwsArgumentError,
      );
    });
  });

  group('MotionMigratingSessionStorage', () {
    late _FakeStorage primary;
    late _FakeStorage legacy;
    late List<String> events;

    MotionMigratingSessionStorage build() => MotionMigratingSessionStorage(
      primary: primary,
      legacy: legacy,
      onEvent: events.add,
    );

    setUp(() {
      primary = _FakeStorage();
      legacy = _FakeStorage();
      events = <String>[];
    });

    test('old record moves to primary, legacy is cleared afterwards', () async {
      legacy.value = _session();
      final storage = build();
      await storage.initialize();

      expect(primary.value, _session());
      expect(legacy.value, isNull);
      expect(await storage.hasAccessToken(), isTrue);
      expect(await storage.accessToken(), _session());
      expect(storage.outcome, MotionSessionMigrationOutcome.migrated);
    });

    test('second launch: no migration, no write', () async {
      legacy.value = _session();
      await build().initialize();
      final writesAfterFirst = primary.persistCalls;

      final second = build();
      await second.initialize();

      expect(primary.persistCalls, writesAfterFirst);
      expect(second.outcome, MotionSessionMigrationOutcome.alreadyMigrated);
      expect(await second.accessToken(), _session());
    });

    test('primary already holds a session: stale legacy is removed, '
        'primary is not overwritten', () async {
      primary.value = _session(access: 'SENTINEL-NEW');
      legacy.value = _session();
      final storage = build();
      await storage.initialize();

      expect(primary.value, _session(access: 'SENTINEL-NEW'));
      expect(primary.persistCalls, 0);
      expect(legacy.value, isNull);
    });

    test('nothing anywhere: nothing is written', () async {
      final storage = build();
      await storage.initialize();

      expect(primary.persistCalls, 0);
      expect(await storage.hasAccessToken(), isFalse);
      expect(storage.outcome, MotionSessionMigrationOutcome.nothingToMigrate);
    });

    test('corrupt legacy record is discarded, not copied', () async {
      for (final bad in ['not json', '[]', '{}', '{"access_token": ""}', '']) {
        primary = _FakeStorage();
        legacy = _FakeStorage(bad);
        final storage = build();
        await storage.initialize();

        expect(primary.persistCalls, 0, reason: 'bad=$bad');
        expect(legacy.value, isNull, reason: 'bad=$bad');
        expect(await storage.hasAccessToken(), isFalse, reason: 'bad=$bad');
        expect(
          storage.outcome,
          MotionSessionMigrationOutcome.corruptDiscarded,
          reason: 'bad=$bad',
        );
      }
    });

    test('primary write fails: session is NOT lost, legacy path stays', () async {
      legacy.value = _session();
      primary.failPersist = StateError('keychain locked');
      final storage = build();
      await storage.initialize();

      expect(legacy.value, _session());
      expect(await storage.accessToken(), _session());
      expect(storage.outcome, MotionSessionMigrationOutcome.fellBackToLegacy);
    });

    test('read-back differs: legacy is kept, partial primary is removed', () async {
      legacy.value = _session();
      primary.corruptOnPersist = true;
      final storage = build();
      await storage.initialize();

      expect(legacy.value, _session());
      expect(primary.value, isNull);
      expect(storage.outcome, MotionSessionMigrationOutcome.fellBackToLegacy);
    });

    test('primary unavailable at initialize: whole run uses legacy', () async {
      legacy.value = _session();
      primary.failInitialize = StateError('no keychain');
      final storage = build();
      await storage.initialize();

      expect(storage.outcome, MotionSessionMigrationOutcome.fellBackToLegacy);
      expect(await storage.accessToken(), _session());
      await storage.persistSession(_session(access: 'SENTINEL-B'));
      expect(legacy.value, _session(access: 'SENTINEL-B'));
      expect(primary.persistCalls, 0);
    });

    test('primary read fails after a good start: falls back, no loss', () async {
      final storage = build();
      await storage.initialize();
      primary.failPersist = StateError('keychain locked');

      await storage.persistSession(_session());
      expect(legacy.value, _session());
      expect(await storage.accessToken(), _session());
    });

    test('persist goes to primary only while healthy', () async {
      final storage = build();
      await storage.initialize();
      await storage.persistSession(_session());

      expect(primary.value, _session());
      expect(legacy.value, isNull);
    });

    test('remove clears both stores', () async {
      primary.value = _session();
      legacy.value = _session();
      final storage = build();
      await storage.initialize();
      legacy.value = _session(); // appears again after initialize
      await storage.removePersistedSession();

      expect(primary.value, isNull);
      expect(legacy.value, isNull);
    });

    test('remove: primary failure still clears legacy, then rethrows', () async {
      final storage = build();
      await storage.initialize();
      primary.value = _session();
      legacy.value = _session();
      primary.failRemove = StateError('keychain locked');

      await expectLater(storage.removePersistedSession(), throwsStateError);
      expect(legacy.value, isNull);
    });

    test('events carry fixed codes only, never a session value', () async {
      legacy.value = _session();
      primary.failPersist = StateError('boom $_sentinel');
      final storage = build();
      await storage.initialize();

      expect(events, isNotEmpty);
      for (final e in events) {
        expect(e.contains(_sentinel), isFalse);
        expect(e.contains('SENTINEL'), isFalse);
        expect(e, matches(RegExp(r'^[a-z_]+$')));
      }
    });
  });
}
