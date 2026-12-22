import 'dart:convert';

import 'package:supabase_flutter/supabase_flutter.dart' show LocalStorage;

/// The key supabase_flutter 2.17.2 uses for its default (legacy) session
/// record: `sb-<first host label>-auth-token`. A host that builds its own
/// legacy store must use exactly this key, or the old session is not found.
String motionLegacySessionKey(String supabaseUrl) =>
    'sb-${Uri.parse(supabaseUrl).host.split('.').first}-auth-token';

/// How [MotionMigratingSessionStorage.initialize] ended. Names only; it never
/// carries a session value.
enum MotionSessionMigrationOutcome {
  /// The primary store already held the (newest) session.
  alreadyMigrated,

  /// The old record was copied to the primary store and verified by a
  /// read-back. The legacy copy stays until a later launch has read a session
  /// from the primary store.
  migrated,

  /// Neither store held a session.
  nothingToMigrate,

  /// A record was not a usable session; it was dropped, not copied.
  corruptDiscarded,

  /// The primary store failed. The legacy store stays authoritative for this
  /// run: the session is never lost and never silently deleted.
  fellBackToLegacy,
}

/// Moves the Supabase session from a [legacy] store to a [primary] store,
/// without losing it. Pure Dart: the caller supplies both [LocalStorage]
/// implementations (OST-058: Core ships no platform code; the host app brings
/// its Keychain-backed store).
///
/// Order of safety: the record is written to [primary], read back and compared.
/// [legacy] is cleared only by a LATER launch that has read a usable session
/// from [primary]: only that proves the copy lasts. Until then every new record
/// is written to [legacy] too, so an older session never comes back from it; a
/// sign-out clears both. A session that starts with no old copy present is
/// written to [primary] only. If [legacy] cannot take a new record its outdated
/// copy is removed at once: no copy is better than an old one. "Launch" means a new instance in a new process:
/// create one instance per process.
///
/// Any [primary] failure switches this instance to
/// [legacy] for the rest of the run instead of dropping the session. Because a
/// fallback write can leave [primary] holding an older (possibly revoked)
/// session, when both stores hold a usable session the one with the later
/// `expires_at` wins; with no usable comparison, [primary] wins. A record that
/// is not a usable session never overrides a usable one.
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

  /// False only when the legacy store failed to initialize. A single failed
  /// legacy read does not set it.
  bool _legacyUsable = true;

  /// A store may refuse a second initialize; one success is enough.
  bool _legacyInitialized = false;

  /// True while [legacy] holds, or may hold, a record: new records then go
  /// there too. Deliberately not reset by [initialize]: a second call in the
  /// same run is not a later launch.
  bool _legacyCopyKept = false;
  int _removeGeneration = 0;
  MotionSessionMigrationOutcome? _outcome;

  /// Set once [initialize] has finished.
  MotionSessionMigrationOutcome get outcome {
    final value = _outcome;
    if (value == null) {
      throw StateError('MotionMigratingSessionStorage is not initialized');
    }
    return value;
  }

  void _emit(String code) {
    try {
      onEvent?.call(code);
    } catch (_) {
      // A host callback must never abort storage operations.
    }
  }

  LocalStorage get _active => _fallback ? legacy : primary;

  void _fallBackTo(String code) {
    _fallback = true;
    _emit(code);
  }

  @override
  Future<void> initialize() async {
    _fallback = false;
    _legacyUsable = true;
    _outcome = null;
    try {
      await primary.initialize();
    } catch (_) {
      _fallBackTo('primary_unavailable');
    }
    try {
      await _initializeLegacy();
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

  Future<void> _initializeLegacy() async {
    if (_legacyInitialized) return;
    await legacy.initialize();
    _legacyInitialized = true;
  }

  Future<MotionSessionMigrationOutcome> _migrate() async {
    // Primary: present, and if present, usable?
    String? primaryRecord;
    bool primaryHas;
    try {
      primaryHas = await primary.hasAccessToken();
      if (primaryHas) primaryRecord = await primary.accessToken();
    } catch (_) {
      _fallBackTo('primary_read_failed');
      return MotionSessionMigrationOutcome.fellBackToLegacy;
    }
    final primaryUsable = primaryRecord != null && _isUsableSession(primaryRecord);

    // Legacy: usable record, garbage record, or none/unreadable.
    String? legacyRecord;
    var legacyGarbage = false;
    if (_legacyUsable) {
      try {
        if (await legacy.hasAccessToken()) {
          final record = await legacy.accessToken();
          if (record != null && _isUsableSession(record)) {
            legacyRecord = record;
          } else {
            legacyGarbage = true;
          }
        }
      } catch (_) {
        _legacyCopyKept = true;
        _emit('legacy_read_failed');
      }
    }

    if (primaryUsable) {
      if (legacyRecord != null && _isNewer(legacyRecord, primaryRecord)) {
        // Fallback write after a primary failure: legacy is the newer session.
        return _copyToPrimary(legacyRecord);
      }
      final keep = _legacyCopyKept && legacyRecord == primaryRecord;
      if (!keep && (legacyRecord != null || legacyGarbage)) {
        await _removeLegacyQuietly();
      }
      return MotionSessionMigrationOutcome.alreadyMigrated;
    }

    if (legacyRecord != null) {
      // A garbage primary record (if any) is overwritten by the copy.
      return _copyToPrimary(legacyRecord);
    }
    if (primaryHas || legacyGarbage) {
      _emit('corrupt_discarded');
      if (primaryHas) await _removePrimaryQuietly();
      if (legacyGarbage) await _removeLegacyQuietly();
      return MotionSessionMigrationOutcome.corruptDiscarded;
    }
    return MotionSessionMigrationOutcome.nothingToMigrate;
  }

  /// Write to primary, read back, compare. Legacy keeps its copy; the next
  /// launch finds primary populated and removes it.
  Future<MotionSessionMigrationOutcome> _copyToPrimary(String record) async {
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
    _legacyCopyKept = true;
    _emit('migrated');
    return MotionSessionMigrationOutcome.migrated;
  }

  /// A session worth keeping: a JSON object with a non-empty `access_token`.
  /// Anything else could not have been restored by Supabase either.
  static bool _isUsableSession(String record) {
    final decoded = _decode(record);
    final token = decoded?['access_token'];
    return token is String && token.isNotEmpty;
  }

  static Map<dynamic, dynamic>? _decode(String record) {
    try {
      final decoded = jsonDecode(record);
      return decoded is Map ? decoded : null;
    } on FormatException {
      return null;
    }
  }

  static int? _expiresAt(String record) {
    final value = _decode(record)?['expires_at'];
    // A non-finite number (e.g. 1e999) has no usable expiry and toInt() would
    // throw on it: treat it as unknown.
    return value is num && value.isFinite ? value.toInt() : null;
  }

  /// True only when both carry `expires_at` and [candidate] is strictly later.
  static bool _isNewer(String candidate, String than) {
    final a = _expiresAt(candidate);
    final b = _expiresAt(than);
    return a != null && b != null && a > b;
  }

  Future<void> _removeLegacyQuietly() async {
    try {
      await legacy.removePersistedSession();
      _legacyCopyKept = false;
    } catch (_) {
      _legacyCopyKept = true;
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
      // No flip to a legacy store that never initialized.
      if (_fallback || !_legacyUsable) rethrow;
      _fallBackTo('primary_read_failed');
      return legacy.hasAccessToken();
    }
  }

  @override
  Future<String?> accessToken() async {
    try {
      return await _active.accessToken();
    } catch (_) {
      if (_fallback || !_legacyUsable) rethrow;
      _fallBackTo('primary_read_failed');
      return legacy.accessToken();
    }
  }

  @override
  Future<void> persistSession(String persistSessionString) async {
    final generation = _removeGeneration;
    if (!_fallback) {
      var legacyStale = false;
      if (_legacyCopyKept && _legacyUsable) {
        // The kept copy follows the session, so it can never bring back an
        // older one.
        try {
          await legacy.persistSession(persistSessionString);
        } catch (_) {
          legacyStale = true;
          _emit('legacy_update_failed');
        }
        // A sign-out that started meanwhile wins.
        if (generation != _removeGeneration) return;
      }
      try {
        await primary.persistSession(persistSessionString);
        if (legacyStale) await _removeLegacyQuietly();
        return;
      } catch (_) {
        // A sign-out that started meanwhile wins: never write the old
        // session to legacy after it.
        if (generation != _removeGeneration) return;
        // No usable legacy store to fall back to: surface the failure.
        if (!_legacyUsable) rethrow;
        _fallBackTo('primary_write_failed');
      }
    }
    await legacy.persistSession(persistSessionString);
  }

  @override
  Future<void> removePersistedSession() async {
    _removeGeneration++;
    // Sign-out must clear both copies. Legacy is always attempted; a primary
    // failure is reported to the caller only after that.
    _legacyCopyKept = false; // a sign-in from here on goes to primary only
    Object? primaryError;
    StackTrace? primaryStack;
    try {
      await primary.removePersistedSession();
    } catch (error, stack) {
      primaryError = error;
      primaryStack = stack;
      _emit('primary_remove_failed');
    }
    try {
      // Also when legacy was unavailable at the start: it may hold a copy.
      await _initializeLegacy();
      _legacyUsable = true;
      await legacy.removePersistedSession();
    } catch (_) {
      // A copy may still be there: the next sign-in must replace it.
      _legacyCopyKept = true;
      // Reported by the primary error below when there is one; otherwise
      // the legacy failure itself is the one to surface.
      if (primaryError == null) rethrow;
      _emit('legacy_cleanup_failed');
    }
    if (primaryError != null) {
      Error.throwWithStackTrace(primaryError, primaryStack!);
    }
  }
}
