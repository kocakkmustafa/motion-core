import 'dart:async';
import 'dart:convert';

import 'package:supabase_flutter/supabase_flutter.dart'
    show GoTrueClient, LocalStorage;

/// A host session store that keeps a note of a sign-out, so that its next start
/// reads no earlier record. Optional: pass such a store as `sessionStorage`.
abstract interface class MotionSignOutNote {
  /// Called when the account reports the sign-out, also while a write of the
  /// store is still running. That write must not lift the note when it ends;
  /// only a later `persistSession` may. That one must win over a note that is
  /// still being written: run both in one order.
  ///
  /// Only leave the note here, it may be called again: the removal follows in
  /// its order through `removePersistedSession` and leaves its own note too.
  /// A store that wraps another implements this and forwards the call;
  /// `MotionMigratingSessionStorage` does not do it by itself.
  Future<void> noteSignedOut();
}

/// Keeps reads and writes of the host's session store in their order.
///
/// From [follow] on a record that is read continues the open session; any
/// other answer is "none". Writes and removals run one after the other.
class MotionOrderedSessionStorage extends LocalStorage {
  MotionOrderedSessionStorage(
    this._host, {
    this.writeWait = const Duration(seconds: 5),
  });

  final LocalStorage _host;

  /// How long a change waits for the one before it: a store that never answers
  /// must not hold up the ones that follow.
  final Duration writeWait;
  GoTrueClient? _auth;

  /// A session was open, stored or removed in this run. Without one a record
  /// that only the second read finds is the first restore.
  bool _used = false;
  Future<void>? _lastChange;

  /// Sign-outs the host was told about.
  int _noted = 0;

  /// Call it when `Supabase.initialize` has returned.
  void follow(GoTrueClient auth) {
    _auth = auth;
    if (auth.currentSession != null) _used = true;
  }

  @override
  Future<void> initialize() => _host.initialize();

  @override
  Future<bool> hasAccessToken() => _host.hasAccessToken();

  @override
  Future<String?> accessToken() async {
    final record = await _host.accessToken();
    // Compared after the read: only the state at its end counts.
    return record == null || _continues(record) ? record : null;
  }

  bool _continues(String record) {
    final auth = _auth;
    if (auth == null) return true; // The first read, before any action.
    final open = auth.currentSession;
    if (open == null) return !_used;
    try {
      final stored = jsonDecode(record) as Map;
      final refresh = stored['refresh_token'];
      return stored['access_token'] == open.accessToken ||
          (refresh != null && refresh == open.refreshToken);
    } catch (_) {
      return false;
    }
  }

  @override
  Future<void> persistSession(String persistSessionString) {
    final noted = _noted;
    return _change(() async {
      // Queued before a sign-out: the host would take it for a new sign-in and
      // lift the note. The removal behind it would delete the record anyway.
      if (noted != _noted) return;
      await _host.persistSession(persistSessionString);
    });
  }

  @override
  Future<void> removePersistedSession() {
    if (_host case final MotionSignOutNote host) {
      _noted++;
      // Not behind a running write: the process may end before that does. The
      // removal reports what goes wrong, so a failed note is not an error here.
      Future.sync(host.noteSignedOut).ignore();
    }
    return _change(_host.removePersistedSession);
  }

  Future<void> _change(Future<void> Function() change) {
    _used = true;
    final before = _lastChange;
    final done = before == null
        ? Future.sync(change)
        : before.timeout(writeWait, onTimeout: () {}).then((_) => change());
    // The caller gets the failure; the next change only waits for the end.
    final ended = done.then<void>((_) {}, onError: (Object _) {});
    _lastChange = ended;
    unawaited(
      ended.then((_) {
        if (identical(_lastChange, ended)) _lastChange = null;
      }),
    );
    return done;
  }
}
