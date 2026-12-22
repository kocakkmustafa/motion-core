// O2-058-T1: the session survives a restart at any point of the move.
//
// The fakes keep memory and disk apart, so a test can restart the phone after
// any storage step. All session values are sentinels.
import 'dart:async';
import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:motion_account/motion_account.dart';
import 'package:supabase_flutter/supabase_flutter.dart' show LocalStorage;

String _session(String name, int expiresAt) => jsonEncode({
  'access_token': 'SENTINEL-$name',
  'refresh_token': 'SENTINEL-REFRESH-$name',
  'token_type': 'bearer',
  'expires_at': expiresAt,
});

final _a = _session('A', 1000);
final _aRefreshed = _session('A2', 2000);
final _b = _session('B', 3000);

/// One phone with both stores. [stopAfter] ends the process after that many
/// storage steps: later calls never answer, as in a process that is gone.
class _Phone {
  _Phone({String? plain, String? vault}) {
    this.plain = _DiskStore(this, writesThrough: true)..seed(plain);
    this.vault = _DiskStore(this, writesThrough: false)..seed(vault);
  }

  late final _DiskStore plain;
  late final _DiskStore vault;
  final events = <String>[];
  int steps = 0;
  int? stopAfter;
  var _stopped = Completer<void>();

  bool get stopped => _stopped.isCompleted;

  Future<T> step<T>(T Function() action) async {
    if (stopped) return Completer<T>().future;
    final result = action();
    steps++;
    if (steps == stopAfter) {
      _stopped.complete();
      return Completer<T>().future;
    }
    return result;
  }

  /// Runs [action] until it ends or the process does.
  Future<void> run(Future<void> Function() action) =>
      Future.any([action(), _stopped.future]);

  Future<MotionMigratingSessionStorage> launch() async {
    final storage = MotionMigratingSessionStorage(
      primary: vault,
      legacy: plain,
      onEvent: events.add,
    );
    await storage.initialize();
    return storage;
  }

  /// A new process: memory is what the disk holds. [flushed] says whether the
  /// secure store's pending writes got there first.
  void restart({required bool flushed}) {
    if (flushed) vault.flush();
    vault.reload();
    plain.reload();
    steps = 0;
    stopAfter = null;
    _stopped = Completer<void>();
  }
}

class _DiskStore extends LocalStorage {
  _DiskStore(this.phone, {required this.writesThrough});

  final _Phone phone;
  final bool writesThrough;
  String? memory;
  String? disk;

  /// The store answers `false`: the change stays in memory.
  bool diskRefuses = false;
  bool failInitialize = false;
  bool _initialized = false;
  bool failRead = false;
  bool failPersist = false;
  bool failRemove = false;

  void seed(String? value) => memory = disk = value;
  void flush() => disk = memory;
  void reload() {
    memory = disk;
    _initialized = false;
  }

  void _set(String? value) {
    memory = value;
    if (writesThrough && !diskRefuses) flush();
  }

  @override
  Future<void> initialize() async {
    if (failInitialize) throw StateError('initialize');
    // Like Supabase's own plain store.
    if (writesThrough && _initialized) throw StateError('initialized twice');
    _initialized = true;
  }

  @override
  Future<bool> hasAccessToken() async => (await accessToken()) != null;

  @override
  Future<String?> accessToken() => phone.step(() {
    if (failRead) throw StateError('read');
    return memory;
  });

  @override
  Future<void> persistSession(String persistSessionString) => phone.step(() {
    if (failPersist) throw StateError('persist');
    _set(persistSessionString);
  });

  @override
  Future<void> removePersistedSession() => phone.step(() {
    if (failRemove) throw StateError('remove');
    _set(null);
  });
}

typedef _Check = void Function(String? session, bool completed, String reason);

/// Stops the process after every single storage step of [action], with and
/// without the secure store's pending writes on disk, then launches twice and
/// hands what each launch sees to [check].
Future<void> _stopAfterEachStep({
  required Future<_Phone> Function() phone,
  required Future<void> Function(_Phone phone) action,
  required _Check check,
}) async {
  for (final flushed in [true, false]) {
    var completed = false;
    var stop = 0;
    while (!completed) {
      stop++;
      final p = await phone();
      p
        ..steps = 0
        ..stopAfter = stop;
      await p.run(() => action(p));
      completed = !p.stopped;
      for (final launch in [1, 2]) {
        p.restart(flushed: launch == 2 || flushed);
        final storage = await p.launch();
        check(
          await storage.accessToken(),
          completed,
          'flushed=$flushed stop=$stop launch=$launch',
        );
      }
    }
    expect(stop, greaterThan(1), reason: 'nothing was interrupted');
  }
}

void main() {
  group('two launches', () {
    test(
      'the plain copy goes at the launch that reads the session back',
      () async {
        final p = _Phone(plain: _a);
        final first = await p.launch();
        expect(first.outcome, MotionSessionMigrationOutcome.migrated);
        expect(await first.accessToken(), _a);
        expect(p.plain.disk, _a);

        p.restart(flushed: true);
        final second = await p.launch();
        expect(second.outcome, MotionSessionMigrationOutcome.alreadyMigrated);
        expect(await second.accessToken(), _a);
        expect(p.plain.disk, isNull);

        p.restart(flushed: true);
        expect(await (await p.launch()).accessToken(), _a);
      },
    );

    test('a copy that did not reach the disk is made again', () async {
      final p = _Phone(plain: _a);
      await p.launch();

      p.restart(flushed: false);
      final second = await p.launch();
      expect(second.outcome, MotionSessionMigrationOutcome.migrated);
      expect(await second.accessToken(), _a);
      expect(p.plain.disk, _a);
    });

    test('initialize again in the same run is not a later launch', () async {
      final p = _Phone(plain: _a);
      final storage = await p.launch();
      await storage.initialize();
      expect(p.plain.disk, _a);

      p.restart(flushed: false);
      expect(await (await p.launch()).accessToken(), _a);
    });

    test('after the second launch the plain store is not written', () async {
      final p = _Phone(plain: _a);
      await p.launch();
      p.restart(flushed: true);
      final second = await p.launch();
      await second.persistSession(_aRefreshed);

      expect(p.vault.memory, _aRefreshed);
      expect(p.plain.disk, isNull);
    });
  });

  group('the process ends after any single step', () {
    test('move: the session is there at the next launches', () async {
      await _stopAfterEachStep(
        phone: () async => _Phone(plain: _a),
        action: (p) => p.launch(),
        check: (session, _, reason) => expect(session, _a, reason: reason),
      );
    });

    test('move of a newer plain session over an older one', () async {
      await _stopAfterEachStep(
        phone: () async => _Phone(plain: _aRefreshed, vault: _a),
        action: (p) => p.launch(),
        check: (session, _, reason) =>
            expect(session, _aRefreshed, reason: reason),
      );
    });

    test('second launch: removing the plain copy loses nothing', () async {
      await _stopAfterEachStep(
        phone: () async => _Phone(plain: _a, vault: _a),
        action: (p) => p.launch(),
        check: (session, _, reason) => expect(session, _a, reason: reason),
      );
    });

    for (final (name, next) in [('refresh', _aRefreshed), ('sign-in', _b)]) {
      test('$name in the launch of the move: never signed out, and a finished '
          '$name stays', () async {
        late MotionMigratingSessionStorage storage;
        await _stopAfterEachStep(
          phone: () async {
            final p = _Phone(plain: _a);
            storage = await p.launch();
            return p;
          },
          action: (_) => storage.persistSession(next),
          check: (session, completed, reason) => expect(
            session,
            completed ? next : anyOf(_a, next),
            reason: reason,
          ),
        );
      });
    }

    test('first sign-in without an old copy: the new session or none, never '
        'in the plain store', () async {
      late MotionMigratingSessionStorage storage;
      late _Phone current;
      await _stopAfterEachStep(
        phone: () async {
          current = _Phone();
          storage = await current.launch();
          return current;
        },
        action: (_) => storage.persistSession(_b),
        check: (session, _, reason) {
          expect(session, anyOf(_b, isNull), reason: reason);
          expect(current.plain.disk, isNull, reason: reason);
        },
      );
    });

    test('sign-in after a sign-out: never the older session', () async {
      late MotionMigratingSessionStorage storage;
      late _Phone current;
      await _stopAfterEachStep(
        phone: () async {
          current = _Phone(plain: _a);
          storage = await current.launch();
          await storage.removePersistedSession();
          current.vault.flush();
          return current;
        },
        action: (_) => storage.persistSession(_b),
        check: (session, _, reason) {
          expect(session, anyOf(_b, isNull), reason: reason);
          expect(current.plain.disk, isNull, reason: reason);
        },
      );
    });

    test('sign-out in the launch of the move: a finished one clears both '
        'stores', () async {
      var completed = false;
      for (var stop = 1; !completed; stop++) {
        final p = _Phone(plain: _a);
        final storage = await p.launch();
        p.vault.flush();
        p
          ..steps = 0
          ..stopAfter = stop;
        await p.run(storage.removePersistedSession);
        completed = !p.stopped;
        p.restart(flushed: true);
        if (completed) {
          expect(p.plain.disk, isNull);
          expect(p.vault.disk, isNull);
        }
        expect(
          await (await p.launch()).accessToken(),
          completed ? isNull : anyOf(_a, isNull),
          reason: 'stop=$stop',
        );
      }
    });
  });

  group('no older session comes back', () {
    test('secure store unreadable at the next launch: the refreshed session '
        'is served', () async {
      final p = _Phone(plain: _a);
      await (await p.launch()).persistSession(_aRefreshed);

      p.restart(flushed: true);
      p.vault.failRead = true;
      final second = await p.launch();
      expect(second.outcome, MotionSessionMigrationOutcome.fellBackToLegacy);
      expect(await second.accessToken(), _aRefreshed);
    });

    test('a plain copy that cannot follow is removed', () async {
      final p = _Phone(plain: _a);
      final storage = await p.launch();
      p.plain.failPersist = true;
      await storage.persistSession(_b);

      expect(p.plain.disk, isNull);
      expect(await storage.accessToken(), _b);
      expect(p.events, contains('legacy_update_failed'));

      // From here on the session is in the secure store only.
      p.plain.failPersist = false;
      await storage.persistSession(_b);
      expect(p.plain.disk, isNull);
      p.restart(flushed: true);
      expect(await (await p.launch()).accessToken(), _b);
    });

    test('a plain copy that could not be removed or read at the second launch '
        'follows the session', () async {
      for (final readFails in [true, false]) {
        final p = _Phone(plain: _a);
        await p.launch();
        p.restart(flushed: true);
        p.plain
          ..failRead = readFails
          ..failRemove = !readFails;
        final second = await p.launch();
        await second.persistSession(_aRefreshed);
        p.plain
          ..failRead = false
          ..failRemove = false;

        p.restart(flushed: true);
        p.vault.failRead = true;
        expect(await (await p.launch()).accessToken(), _aRefreshed);
      }
    });

    test('plain store unavailable at the start: sign-out clears it, or '
        'reports that it could not', () async {
      for (final comesBack in [true, false]) {
        final p = _Phone(plain: _a);
        await p.launch();
        p.restart(flushed: true);
        p.plain.failInitialize = true;
        final second = await p.launch();
        expect(await second.accessToken(), _a);

        p.plain.failInitialize = !comesBack;
        if (comesBack) {
          await second.removePersistedSession();
          expect(p.plain.disk, isNull);
        } else {
          await expectLater(second.removePersistedSession(), throwsStateError);
        }
        expect(p.vault.memory, isNull);
      }
    });

    test('initialize again, then sign-out: both stores are cleared', () async {
      final p = _Phone(plain: _a);
      final storage = await p.launch();
      await storage.initialize();
      await storage.removePersistedSession();
      expect(p.plain.disk, isNull);
      expect(p.vault.memory, isNull);
    });

    test('a sign-out that starts during a write wins', () async {
      final p = _Phone(plain: _a);
      final storage = await p.launch();
      final write = storage.persistSession(_aRefreshed);
      await storage.removePersistedSession();
      await write;

      expect(p.plain.disk, isNull);
      expect(p.vault.memory, isNull);
      p.restart(flushed: true);
      expect(await (await p.launch()).hasAccessToken(), isFalse);
    });
  });

  group('failing delete', () {
    test(
      'of the plain copy at the second launch: signed in, tried again',
      () async {
        final p = _Phone(plain: _a);
        await p.launch();
        p.restart(flushed: true);
        p.plain.failRemove = true;
        expect(await (await p.launch()).accessToken(), _a);
        expect(p.events, contains('legacy_cleanup_failed'));

        p.plain.failRemove = false;
        p.restart(flushed: true);
        expect(await (await p.launch()).accessToken(), _a);
        expect(p.plain.disk, isNull);
      },
    );

    test('of the plain copy at sign-out is reported, and the next sign-in '
        'replaces it', () async {
      final p = _Phone(plain: _a);
      final storage = await p.launch();
      p.plain.failRemove = true;
      await expectLater(storage.removePersistedSession(), throwsStateError);
      expect(p.vault.memory, isNull);

      await storage.persistSession(_b);
      expect(p.plain.disk, _b);
      p.restart(flushed: false);
      expect(await (await p.launch()).accessToken(), _b);
    });

    test('of the secure copy at sign-out: the plain copy goes, the error is '
        'reported', () async {
      final p = _Phone(plain: _a);
      final storage = await p.launch();
      p.vault.failRemove = true;
      await expectLater(storage.removePersistedSession(), throwsStateError);
      expect(p.plain.disk, isNull);
      expect(p.events, contains('primary_remove_failed'));
    });
  });

  group('plain store that answers false: the next launch settles it', () {
    test(
      'to the delete at the second launch: signed in, tried again',
      () async {
        final p = _Phone(plain: _a);
        await p.launch();
        p.restart(flushed: true);
        p.plain.diskRefuses = true;
        expect(await (await p.launch()).accessToken(), _a);
        expect(p.plain.disk, _a);

        p.plain.diskRefuses = false;
        p.restart(flushed: true);
        expect(await (await p.launch()).accessToken(), _a);
        expect(p.plain.disk, isNull);
      },
    );

    test('to a refresh: the newer session in the secure store wins', () async {
      final p = _Phone(plain: _a);
      final storage = await p.launch();
      p.plain.diskRefuses = true;
      await storage.persistSession(_aRefreshed);
      expect(p.plain.disk, _a);

      p.plain.diskRefuses = false;
      p.restart(flushed: true);
      expect(await (await p.launch()).accessToken(), _aRefreshed);
      expect(p.plain.disk, isNull);
    });
  });
}
