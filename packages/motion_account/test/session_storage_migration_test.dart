// OST-058: opt-in session storage seam + pure-Dart migration helper.
//
// No platform code here: both stores are in-memory fakes. The fake session
// value is a sentinel; no test, log line or error text may ever contain it.
import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:motion_account/motion_account.dart';
import 'package:supabase_flutter/supabase_flutter.dart';

const _sentinel = 'SENTINEL-TOKEN-0f3a9c';

String _session({String access = _sentinel, int? expiresAt}) => jsonEncode({
  'access_token': access,
  'refresh_token': 'SENTINEL-REFRESH-77be',
  'expires_in': 3600,
  'token_type': 'bearer',
  if (expiresAt != null) 'expires_at': expiresAt,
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

    test(
      'primary write fails: session is NOT lost, legacy path stays',
      () async {
        legacy.value = _session();
        primary.failPersist = StateError('keychain locked');
        final storage = build();
        await storage.initialize();

        expect(legacy.value, _session());
        expect(await storage.accessToken(), _session());
        expect(storage.outcome, MotionSessionMigrationOutcome.fellBackToLegacy);
      },
    );

    test(
      'read-back differs: legacy is kept, partial primary is removed',
      () async {
        legacy.value = _session();
        primary.corruptOnPersist = true;
        final storage = build();
        await storage.initialize();

        expect(legacy.value, _session());
        expect(primary.value, isNull);
        expect(storage.outcome, MotionSessionMigrationOutcome.fellBackToLegacy);
      },
    );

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

    // Review MAJOR-1: a fallback write after a primary failure must win the
    // next launch; the stale primary copy must not resurrect a revoked session.
    test('stale primary + newer legacy (fallback write): newer wins', () async {
      primary.value = _session(access: 'SENTINEL-OLD', expiresAt: 1000);
      legacy.value = _session(access: 'SENTINEL-NEW', expiresAt: 2000);
      final storage = build();
      await storage.initialize();

      expect(primary.value, _session(access: 'SENTINEL-NEW', expiresAt: 2000));
      expect(legacy.value, isNull);
      expect(
        await storage.accessToken(),
        _session(access: 'SENTINEL-NEW', expiresAt: 2000),
      );
      expect(storage.outcome, MotionSessionMigrationOutcome.migrated);
    });

    test('newer legacy but primary write fails again: legacy kept', () async {
      primary.value = _session(access: 'SENTINEL-OLD', expiresAt: 1000);
      legacy.value = _session(access: 'SENTINEL-NEW', expiresAt: 2000);
      primary.failPersist = StateError('keychain locked');
      final storage = build();
      await storage.initialize();

      expect(legacy.value, _session(access: 'SENTINEL-NEW', expiresAt: 2000));
      expect(
        await storage.accessToken(),
        _session(access: 'SENTINEL-NEW', expiresAt: 2000),
      );
      expect(storage.outcome, MotionSessionMigrationOutcome.fellBackToLegacy);
    });

    test(
      'newer primary + older legacy: primary kept, legacy cleared',
      () async {
        primary.value = _session(access: 'SENTINEL-P', expiresAt: 3000);
        legacy.value = _session(access: 'SENTINEL-L', expiresAt: 2000);
        final storage = build();
        await storage.initialize();

        expect(primary.value, _session(access: 'SENTINEL-P', expiresAt: 3000));
        expect(primary.persistCalls, 0);
        expect(legacy.value, isNull);
      },
    );

    // Review MAJOR-2: a garbage primary record must not delete a good legacy one.
    test(
      'garbage primary + good legacy: legacy migrates, not deleted',
      () async {
        for (final bad in ['junk', '{}', '']) {
          primary = _FakeStorage(bad);
          legacy = _FakeStorage(_session());
          final storage = build();
          await storage.initialize();

          expect(primary.value, _session(), reason: 'bad=$bad');
          expect(legacy.value, isNull, reason: 'bad=$bad');
          expect(storage.outcome, MotionSessionMigrationOutcome.migrated);
        }
      },
    );

    test('garbage primary + nothing in legacy: garbage removed', () async {
      primary.value = 'junk';
      final storage = build();
      await storage.initialize();

      expect(primary.value, isNull);
      expect(await storage.hasAccessToken(), isFalse);
      expect(storage.outcome, MotionSessionMigrationOutcome.corruptDiscarded);
    });

    test(
      'garbage primary, legacy good, primary write fails: legacy kept',
      () async {
        primary.value = 'junk';
        legacy.value = _session();
        primary.failPersist = StateError('keychain locked');
        final storage = build();
        await storage.initialize();

        expect(legacy.value, _session());
        expect(await storage.accessToken(), _session());
      },
    );

    // Review MINOR-3: a failed legacy READ must not disable legacy cleanup.
    test(
      'legacy read failure at start: sign-out still clears legacy',
      () async {
        legacy.value = _session();
        legacy.failRead = StateError('transient');
        final storage = build();
        await storage.initialize();
        legacy.failRead = null;
        await storage.removePersistedSession();

        expect(legacy.value, isNull);
        expect(primary.value, isNull);
      },
    );

    // Review MINOR-4: a failed primary removal is reported, also in fallback.
    test('sign-out while primary removal fails reports an event', () async {
      final storage = build();
      await storage.initialize();
      primary.failRemove = StateError('keychain locked');
      await expectLater(storage.removePersistedSession(), throwsStateError);
      expect(events, contains('primary_remove_failed'));
    });

    test(
      'sign-out in fallback still clears legacy and reports primary error',
      () async {
        legacy.value = _session();
        primary.failInitialize = StateError('no keychain');
        primary.failRemove = StateError('no keychain');
        final storage = build();
        await storage.initialize();
        await expectLater(storage.removePersistedSession(), throwsStateError);

        expect(legacy.value, isNull);
        expect(events, contains('primary_remove_failed'));
      },
    );

    // Review MINOR-5: a persist that fails after sign-out began must not
    // write the old session to legacy.
    test('persist failing after a sign-out started is dropped', () async {
      final storage = build();
      await storage.initialize();
      primary.failPersist = StateError('keychain locked');
      final persist = storage.persistSession(_session());
      await storage.removePersistedSession();
      await persist;

      expect(legacy.value, isNull);
      expect(legacy.persistCalls, 0); // not even attempted (re-review test gap)
    });

    // Re-review MINOR-1: a hostile/corrupt expires_at must never crash start.
    test('non-finite expires_at does not throw at initialize', () async {
      const huge = '{"access_token":"SENTINEL-X","expires_at":1e999}';
      primary.value = huge;
      legacy.value = _session(expiresAt: 5);
      final storage = build();
      await storage.initialize(); // must not throw
      expect(storage.outcome, isNotNull);
      expect(await storage.hasAccessToken(), isTrue);
    });

    // Re-review MINOR-2: no read-side flip to a legacy that never initialized.
    test(
      'legacy unusable + primary read fails mid-run: error surfaces',
      () async {
        legacy.failInitialize = StateError('legacy down');
        final storage = build();
        await storage.initialize();
        primary.failRead = StateError('keychain locked');

        await expectLater(storage.hasAccessToken(), throwsStateError);
        await expectLater(storage.accessToken(), throwsStateError);
        primary.failRead = null;
        await storage.persistSession(_session()); // still goes to primary
        expect(primary.value, _session());
        expect(legacy.persistCalls, 0);
      },
    );

    // Re-review MINOR-3: the primary failure is not masked by a legacy one.
    test(
      'sign-out: legacy removal failure does not mask the primary error',
      () async {
        final storage = build();
        await storage.initialize();
        primary.failRemove = StateError('primary');
        legacy.failRemove = ArgumentError('legacy');

        await expectLater(storage.removePersistedSession(), throwsStateError);
      },
    );

    // Re-review NIT: a throwing host callback must not abort initialize.
    test('a throwing onEvent callback does not abort initialize', () async {
      legacy.value = _session();
      final storage = MotionMigratingSessionStorage(
        primary: primary,
        legacy: legacy,
        onEvent: (_) => throw StateError('host callback'),
      );
      await storage.initialize();
      expect(storage.outcome, MotionSessionMigrationOutcome.migrated);
      expect(primary.value, _session());
    });

    // Review MINOR-6: no flip to a legacy store that never initialized.
    test(
      'legacy unusable + primary write fails: error surfaces, no flip',
      () async {
        legacy.failInitialize = StateError('legacy down');
        final storage = build();
        await storage.initialize();
        primary.failPersist = StateError('keychain locked');

        await expectLater(storage.persistSession(_session()), throwsStateError);
        expect(legacy.persistCalls, 0);
      },
    );

    test('both stores down at initialize: rethrows', () async {
      primary.failInitialize = StateError('a');
      legacy.failInitialize = StateError('b');
      await expectLater(build().initialize(), throwsStateError);
    });

    test('initialize twice starts from a clean state', () async {
      primary.failInitialize = StateError('no keychain');
      legacy.value = _session();
      final storage = build();
      await storage.initialize();
      expect(storage.outcome, MotionSessionMigrationOutcome.fellBackToLegacy);

      primary.failInitialize = null;
      await storage.initialize();
      expect(storage.outcome, MotionSessionMigrationOutcome.migrated);
    });

    test('mid-run primary read failure: falls back to legacy', () async {
      final storage = build();
      await storage.initialize();
      primary.failRead = StateError('keychain locked');
      expect(await storage.hasAccessToken(), isFalse);
      expect(await storage.accessToken(), isNull);
      expect(events, contains('primary_read_failed'));
    });

    test('legacy key helper matches Supabase derivation', () {
      expect(
        motionLegacySessionKey('https://abcd1234.supabase.co'),
        'sb-abcd1234-auth-token',
      );
      expect(
        motionLegacySessionKey('http://127.0.0.1:54321'),
        'sb-127-auth-token',
      );
    });

    test('persist failure after a good start: falls back, no loss', () async {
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

    test(
      'remove: primary failure still clears legacy, then rethrows',
      () async {
        final storage = build();
        await storage.initialize();
        primary.value = _session();
        legacy.value = _session();
        primary.failRemove = StateError('keychain locked');

        await expectLater(storage.removePersistedSession(), throwsStateError);
        expect(legacy.value, isNull);
      },
    );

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
