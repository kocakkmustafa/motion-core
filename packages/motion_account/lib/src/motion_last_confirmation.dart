import 'dart:async';

/// How long after the server's last confirmation a start without a network may
/// open the account again. The same length as the offline days of a membership.
const Duration motionOfflineStartLimit = Duration(days: 7);

/// The person the server confirmed last on this device, and when. No token,
/// e-mail or secret: it opens nothing without that person's stored session.
class MotionLastConfirmation {
  const MotionLastConfirmation({
    required this.userId,
    required this.confirmedAt,
  });

  final String userId;

  /// Device-clock time of the server's answer.
  final DateTime confirmedAt;

  Map<String, Object?> toJson() => {
    'userId': userId,
    'confirmedAt': confirmedAt.toUtc().toIso8601String(),
  };

  /// Null for anything that is not a complete, well-typed record.
  static MotionLastConfirmation? fromJson(Object? json) {
    if (json is! Map) return null;
    final userId = json['userId'];
    final at = json['confirmedAt'];
    if (userId is! String || userId.isEmpty || at is! String) return null;
    final confirmedAt = DateTime.tryParse(at);
    return confirmedAt == null
        ? null
        : MotionLastConfirmation(userId: userId, confirmedAt: confirmedAt);
  }
}

/// Where the last confirmation lives between app launches. Hosts back it with
/// their own storage, outside device backups. One record at a time.
abstract interface class MotionLastConfirmationStore {
  Future<MotionLastConfirmation?> read();
  Future<void> write(MotionLastConfirmation confirmation);
  Future<void> clear();
}

/// Package-internal: the runtime's use of the host's store. Writes and clears
/// keep their order. A store that cannot be read or written only costs the
/// offline start. A clear is tried twice; if both fail, or an operation of the
/// store hangs, the old record stays until a later clear or write works, or
/// until [motionOfflineStartLimit] is over.
class LastConfirmationKeeper {
  LastConfirmationKeeper(this._store, {DateTime Function()? clock})
    : _clock = clock ?? DateTime.now;

  final MotionLastConfirmationStore _store;
  final DateTime Function() _clock;
  Future<void> _tail = Future<void>.value();

  /// The id of the person confirmed within [motionOfflineStartLimit], or null.
  /// A clock set back makes the age negative: not plausible evidence.
  Future<String?> recentUserId() async {
    try {
      final last = await _store.read().timeout(const Duration(seconds: 2));
      if (last == null) return null;
      final age = _clock().difference(last.confirmedAt);
      return !age.isNegative && age < motionOfflineStartLimit
          ? last.userId
          : null;
    } catch (_) {
      return null;
    }
  }

  void confirmed(String userId) {
    final record = MotionLastConfirmation(
      userId: userId,
      confirmedAt: _clock(),
    );
    _enqueue(() => _store.write(record));
  }

  void forget() => _enqueue(() async {
    try {
      await _store.clear();
    } catch (_) {
      await _store.clear();
    }
  });

  void _enqueue(Future<void> Function() operation) {
    _tail = _tail.then((_) => operation()).catchError((Object _) {});
  }
}
