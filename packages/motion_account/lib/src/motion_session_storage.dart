import 'dart:convert';

import 'package:supabase_flutter/supabase_flutter.dart' show LocalStorage;

/// How [MotionMigratingSessionStorage.initialize] ended. Names only; it never
/// carries a session value.
enum MotionSessionMigrationOutcome {
  /// The primary store already held the session (second launch onwards).
  alreadyMigrated,

  /// The old record was copied to the primary store, verified by a read-back,
  /// and only then removed from the legacy store.
  migrated,

  /// Neither store held a session.
  nothingToMigrate,

  /// The old record was not a usable session; it was dropped, not copied.
  corruptDiscarded,

  /// The primary store failed. The legacy store stays authoritative for this
  /// run: the session is never lost and never silently deleted.
  fellBackToLegacy,
}

/// Moves the Supabase session from a [legacy] store to a [primary] store once,
/// without losing it. Pure Dart: the caller supplies both [LocalStorage]
/// implementations (OST-058: Core ships no platform code; the host app brings
/// its Keychain-backed store).
///
/// Order of safety: the record is written to [primary], read back and compared
/// BEFORE [legacy] is cleared. Any [primary] failure switches this instance to
/// [legacy] for the rest of the run instead of dropping the session.
///
/// No method here ever writes a session value to a log, an event or an error
/// message. [onEvent] receives fixed lowercase codes only.
class MotionMigratingSessionStorage extends LocalStorage {
  MotionMigratingSessionStorage({
    required this.primary,
    required this.legacy,
    this.onEvent,
  });

  final LocalStorage primary;
  final LocalStorage legacy;

  /// Receives fixed codes such as `migrated` or `primary_write_failed`.
  final void Function(String code)? onEvent;

  bool _fallback = false;
  bool _legacyUsable = true;
  MotionSessionMigrationOutcome? _outcome;

  /// Set once [initialize] has finished.
  MotionSessionMigrationOutcome get outcome {
    final value = _outcome;
    if (value == null) {
      throw StateError('MotionMigratingSessionStorage is not initialized');
    }
    return value;
  }

  void _emit(String code) => onEvent?.call(code);

  LocalStorage get _active => _fallback ? legacy : primary;

  void _fallBackTo(String code) {
    _fallback = true;
    _emit(code);
  }

  @override
  Future<void> initialize() async {
    try {
      await primary.initialize();
    } catch (_) {
      _fallBackTo('primary_unavailable');
    }
    try {
      await legacy.initialize();
    } catch (_) {
      if (_fallback) rethrow; // both stores down: nothing safe to use.
      _legacyUsable = false;
      _emit('legacy_unavailable');
    }
    if (_fallback) {
      _outcome = MotionSessionMigrationOutcome.fellBackToLegacy;
      return;
    }
    _outcome = await _migrate();
  }

  Future<MotionSessionMigrationOutcome> _migrate() async {
    final bool primaryHas;
    try {
      primaryHas = await primary.hasAccessToken();
    } catch (_) {
      _fallBackTo('primary_read_failed');
      return MotionSessionMigrationOutcome.fellBackToLegacy;
    }

    bool legacyHas = false;
    if (_legacyUsable) {
      try {
        legacyHas = await legacy.hasAccessToken();
      } catch (_) {
        _legacyUsable = false;
        _emit('legacy_unavailable');
      }
    }

    if (primaryHas) {
      // Primary wins and is never overwritten; a leftover legacy copy goes.
      if (legacyHas) await _removeLegacyQuietly();
      return MotionSessionMigrationOutcome.alreadyMigrated;
    }
    if (!legacyHas) return MotionSessionMigrationOutcome.nothingToMigrate;

    final String? record;
    try {
      record = await legacy.accessToken();
    } catch (_) {
      _legacyUsable = false;
      _emit('legacy_unavailable');
      return MotionSessionMigrationOutcome.nothingToMigrate;
    }
    if (record == null || !_isUsableSession(record)) {
      _emit('legacy_corrupt_discarded');
      await _removeLegacyQuietly();
      return MotionSessionMigrationOutcome.corruptDiscarded;
    }

    try {
      await primary.persistSession(record);
      final readBack = await primary.accessToken();
      if (readBack != record) {
        await _removePrimaryQuietly();
        _fallBackTo('primary_readback_mismatch');
        return MotionSessionMigrationOutcome.fellBackToLegacy;
      }
    } catch (_) {
      await _removePrimaryQuietly();
      _fallBackTo('primary_write_failed');
      return MotionSessionMigrationOutcome.fellBackToLegacy;
    }
    // Verified. Only now does the old copy go; a failure here is harmless
    // (the next launch finds primary populated and removes it).
    await _removeLegacyQuietly();
    _emit('migrated');
    return MotionSessionMigrationOutcome.migrated;
  }

  /// A session worth keeping: a JSON object with a non-empty `access_token`.
  /// Anything else could not have been restored by Supabase either.
  static bool _isUsableSession(String record) {
    try {
      final decoded = jsonDecode(record);
      if (decoded is! Map) return false;
      final token = decoded['access_token'];
      return token is String && token.isNotEmpty;
    } on FormatException {
      return false;
    }
  }

  Future<void> _removeLegacyQuietly() async {
    try {
      await legacy.removePersistedSession();
    } catch (_) {
      _emit('legacy_cleanup_failed');
    }
  }

  Future<void> _removePrimaryQuietly() async {
    try {
      await primary.removePersistedSession();
    } catch (_) {
      _emit('primary_cleanup_failed');
    }
  }

  @override
  Future<bool> hasAccessToken() async {
    try {
      return await _active.hasAccessToken();
    } catch (_) {
      if (_fallback) rethrow;
      _fallBackTo('primary_read_failed');
      return legacy.hasAccessToken();
    }
  }

  @override
  Future<String?> accessToken() async {
    try {
      return await _active.accessToken();
    } catch (_) {
      if (_fallback) rethrow;
      _fallBackTo('primary_read_failed');
      return legacy.accessToken();
    }
  }

  @override
  Future<void> persistSession(String persistSessionString) async {
    if (!_fallback) {
      try {
        await primary.persistSession(persistSessionString);
        return;
      } catch (_) {
        _fallBackTo('primary_write_failed');
      }
    }
    await legacy.persistSession(persistSessionString);
  }

  @override
  Future<void> removePersistedSession() async {
    // Sign-out must clear both copies. Legacy is always attempted; a primary
    // failure is reported to the caller only after that.
    Object? primaryError;
    StackTrace? primaryStack;
    try {
      await primary.removePersistedSession();
    } catch (error, stack) {
      primaryError = error;
      primaryStack = stack;
    }
    if (_legacyUsable) await legacy.removePersistedSession();
    if (primaryError != null && !_fallback) {
      Error.throwWithStackTrace(primaryError, primaryStack!);
    }
  }
}
