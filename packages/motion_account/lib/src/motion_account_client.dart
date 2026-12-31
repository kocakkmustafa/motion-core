import 'dart:async';

import 'package:supabase_flutter/supabase_flutter.dart';

import 'motion_account_deadline.dart';
import 'motion_age_policy.dart';
import 'motion_device_consent.dart';
import 'motion_email.dart';
import 'motion_last_confirmation.dart';

export 'motion_account_deadline.dart'
    show MotionAccountOperation, MotionOperationUnknown;

/// Fixed product boundary. One login works across all five apps. Individual
/// rights stay in one app; a verified Motion+ right covers all five.
enum MotionApp { ostinato, gravita, choreia, jablab, lissom }

/// The server's ADVISORY "recommended minimum version" of this app, per store
/// platform (OST-204). Each value is `x.y.z` (three numbers, no build suffix);
/// a platform the server did not name is null. The host compares it with its
/// own version and may show a dismissible prompt; nothing here blocks use.
/// Only a signed-in account receives it (it rides on the membership answer).
class MotionRecommendedMinVersion {
  const MotionRecommendedMinVersion({this.ios, this.android});

  final String? ios;
  final String? android;

  static final RegExp _version = RegExp(
    r'^(0|[1-9]\d{0,3})\.(0|[1-9]\d{0,3})\.(0|[1-9]\d{0,3})$',
  );

  /// Null for anything that is not a well-formed value: absent, not a map,
  /// empty, or any platform that is not `x.y.z` (the whole value is dropped,
  /// as on the server).
  static MotionRecommendedMinVersion? fromJson(Object? json) {
    if (json is! Map) return null;
    String? read(String platform) {
      if (!json.containsKey(platform)) return null;
      final value = json[platform];
      if (value is! String || !_version.hasMatch(value)) {
        throw const FormatException('malformed recommendedMinVersion');
      }
      return value;
    }

    try {
      final ios = read('ios');
      final android = read('android');
      return ios == null && android == null
          ? null
          : MotionRecommendedMinVersion(ios: ios, android: android);
    } on FormatException {
      return null;
    }
  }

  Map<String, Object?> toJson() => {
    if (ios != null) 'ios': ios,
    if (android != null) 'android': android,
  };
}

/// Store-refreshed rights for the selected app and the whole Motion account.
/// [anyActive] lets the purchase screen prevent an overlapping subscription.
class MotionMembershipStatus {
  const MotionMembershipStatus({
    required this.active,
    required this.anyActive,
    this.verifiedAt,
    this.fromCache = false,
    this.recommendedMinVersion,
  });

  final bool active;
  final bool anyActive;

  /// The server's advisory recommended minimum version of this app, when it
  /// sent a well-formed one with the answer; else null.
  final MotionRecommendedMinVersion? recommendedMinVersion;

  /// Device-clock time of the server answer this status stands for. Null for
  /// a status that did not come from this client's membership read.
  final DateTime? verifiedAt;

  /// True when the answer was served from the opt-in membership cache instead
  /// of a fresh server round trip.
  final bool fromCache;
}

/// How long an opt-in [MotionMembershipCache] reuses one server answer.
const Duration motionMembershipCacheTtl = Duration(minutes: 10);

/// How long the last server-verified ACTIVE answer keeps paid content open
/// when the server cannot be reached (opt-in [MotionMembershipCache]).
const Duration motionMembershipOfflineGrace = Duration(days: 7);

/// One server-verified membership answer as the device keeps it. It is bound
/// to the account and the app: a record never answers for anyone else.
class MotionMembershipRecord {
  const MotionMembershipRecord({
    required this.userId,
    required this.app,
    required this.active,
    required this.anyActive,
    required this.verifiedAt,
    this.recommendedMinVersion,
  });

  final String userId;

  /// [MotionApp.name] of the app that asked.
  final String app;
  final bool active;
  final bool anyActive;
  final DateTime verifiedAt;

  /// The advisory recommended minimum version that came with the answer
  /// (OST-204); null when there was none. Optional in the stored form: a
  /// record written before the field existed reads as null, and a record with
  /// the field is read by the earlier reader, which looks at known keys only.
  final MotionRecommendedMinVersion? recommendedMinVersion;

  Map<String, Object?> toJson() => {
    'userId': userId,
    'app': app,
    'active': active,
    'anyActive': anyActive,
    'verifiedAt': verifiedAt.toUtc().toIso8601String(),
    if (recommendedMinVersion != null)
      'recommendedMinVersion': recommendedMinVersion!.toJson(),
  };

  /// Null for anything that is not a complete, well-typed record.
  static MotionMembershipRecord? fromJson(Object? json) {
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
    final verifiedAt = DateTime.tryParse(at);
    if (verifiedAt == null) return null;
    return MotionMembershipRecord(
      userId: userId,
      app: app,
      active: active,
      anyActive: anyActive,
      verifiedAt: verifiedAt,
      // A malformed value costs the value, never the record.
      recommendedMinVersion: MotionRecommendedMinVersion.fromJson(
        json['recommendedMinVersion'],
      ),
    );
  }
}

/// Where the last server-verified answer lives between app launches. Hosts
/// back it with their own storage (the package adds no storage dependency).
/// One record at a time: a different account's answer replaces the previous.
/// The cache does not wait for a write or clear before it issues the next one:
/// a host store should run its operations in the order they are called (for
/// example through one queue), or a late write can outlive a clear.
abstract interface class MotionMembershipStore {
  Future<MotionMembershipRecord?> read();
  Future<void> write(MotionMembershipRecord record);
  Future<void> clear();
}

/// Process-lifetime store: the default when a host gives none.
class MotionMemoryMembershipStore implements MotionMembershipStore {
  MotionMembershipRecord? _record;

  @override
  Future<MotionMembershipRecord?> read() async => _record;

  @override
  Future<void> write(MotionMembershipRecord record) async => _record = record;

  @override
  Future<void> clear() async => _record = null;
}

/// Opt-in membership answer cache for [MotionAccountClient].
///
/// Pass one to the client's `membershipCache` to reuse a server answer for
/// [ttl], to serve the last verified ACTIVE answer for [offlineGrace] while
/// the server cannot be reached, and to keep one request in flight per
/// account. Without it the client behaves exactly as before.
///
/// The [store] is only ever an optimisation: a read or write that fails, or
/// takes longer than [storeTimeout], counts as lost and never holds an answer
/// back.
class MotionMembershipCache {
  MotionMembershipCache({
    this.ttl = motionMembershipCacheTtl,
    this.offlineGrace = motionMembershipOfflineGrace,
    this.storeTimeout = const Duration(seconds: 2),
    MotionMembershipStore? store,
    DateTime Function()? clock,
  }) : store = store ?? MotionMemoryMembershipStore(),
       clock = clock ?? DateTime.now;

  final Duration ttl;
  final Duration offlineGrace;

  /// How long one store read or write may take before it counts as lost.
  final Duration storeTimeout;
  final MotionMembershipStore store;
  final DateTime Function() clock;

  // Freshness belongs to an invalidation epoch: a remembered answer is fresh
  // only in the epoch it was stored (or loaded) in and while younger than
  // [ttl]. [invalidate] opens a new epoch; the answer itself stays as the
  // evidence the offline grace is measured from.
  int _epoch = 0;

  // Counts [clear] calls: a store read that began before one must not put the
  // record it returns back into memory (the account it belonged to is gone).
  int _clears = 0;

  // Requests are numbered in the order they were asked: a slower, older
  // request never overwrites what a newer one already remembered.
  int _requests = 0;
  int _remembered = 0;
  _MembershipEntry? _entry;
  final _inFlight = <String, Future<MotionMembershipStatus>>{};

  /// Makes every remembered answer stale. A request still in flight was asked
  /// before whatever changed: its caller keeps that answer, but nobody joins
  /// it afterwards and it is not remembered.
  void invalidate() {
    _epoch++;
    _inFlight.clear();
  }

  /// [invalidate] and forget the answer too, in memory and (best effort) in
  /// the store. For sign-out and account deletion.
  Future<void> clear() async {
    invalidate();
    _clears++;
    _entry = null;
    try {
      await store.clear().timeout(storeTimeout);
    } catch (_) {
      // Best effort: the record belongs to this account and app only.
    }
  }

  /// The remembered record of [userId] for [app]: memory first, then the
  /// store. A record of another account or app is a miss, and a store that
  /// fails or hangs is a miss too (the cache is an optimisation, never a
  /// dependency).
  Future<_MembershipEntry?> _lookup(String userId, String app) async {
    var entry = _entry;
    if (entry == null) {
      final clears = _clears;
      try {
        final stored = await store.read().timeout(storeTimeout);
        // Cleared while the read was running: what it returned is forgotten.
        if (clears != _clears) return null;
        entry = _entry;
        if (entry == null && stored != null) {
          // A record from an earlier run predates every invalidation of this
          // one: it is stale as soon as this run has invalidated anything.
          entry = _entry = _MembershipEntry(stored, _epoch == 0 ? 0 : -1);
        }
      } catch (_) {
        return null;
      }
    }
    if (entry == null) return null;
    final record = entry.record;
    return record.userId == userId && record.app == app ? entry : null;
  }

  bool _fresh(_MembershipEntry entry) {
    if (entry.epoch != _epoch) return false;
    final age = clock().difference(entry.record.verifiedAt);
    return !age.isNegative && age < ttl;
  }

  /// A device clock set back makes the age negative: not plausible evidence.
  bool _withinGrace(MotionMembershipRecord record) {
    final age = clock().difference(record.verifiedAt);
    return !age.isNegative && age < offlineGrace;
  }

  void _remember(MotionMembershipRecord record, int epoch, int request) {
    if (epoch != _epoch) return; // asked before an invalidation
    if (request < _remembered) return; // a newer question already answered
    _remembered = request;
    _entry = _MembershipEntry(record, _epoch);
    unawaited(_persist(record));
  }

  Future<void> _persist(MotionMembershipRecord record) async {
    try {
      await store.write(record).timeout(storeTimeout);
    } catch (_) {
      // Best effort: memory still serves the TTL.
    }
  }
}

class _MembershipEntry {
  const _MembershipEntry(this.record, this.epoch);

  final MotionMembershipRecord record;
  final int epoch;
}

/// Parent/guardian approval state of a teen account below its consent age.
enum MotionParentalConsent {
  none,
  pending,
  approved,
  denied,
  expired,

  /// The parent withdrew an approval: account features close again.
  withdrawn,
}

/// Age declaration and consent state of the signed-in account.
class MotionAgeStatus {
  const MotionAgeStatus({required this.declaration, required this.consent});

  /// Null for an account created before age declarations (ask once).
  final MotionAgeDeclaration? declaration;
  final MotionParentalConsent consent;

  bool get declared => declaration != null;

  /// Band on the device clock. The server recomputes it for enforcement.
  ///
  /// [underThirteenConsent] (default false) maps an under-13 declaration to
  /// [MotionAgeBand.underThirteenConsentRequired] instead of `blocked`.
  MotionAgeBand? bandOn(DateTime today, {bool underThirteenConsent = false}) =>
      declaration == null
      ? null
      : MotionAgePolicy.bandFor(
          declaration!,
          today: today,
          underThirteenConsent: underThirteenConsent,
        );

  /// Account features stay closed until a required parent approves.
  ///
  /// With [underThirteenConsent] an under-13 account is restricted only
  /// while its consent is not `approved` (a `withdrawn` approval restricts
  /// again). Without it, the first-release rule: under 13 is always closed.
  bool restrictedOn(DateTime today, {bool underThirteenConsent = false}) {
    final band = bandOn(today, underThirteenConsent: underThirteenConsent);
    if (band == MotionAgeBand.underThirteenConsentRequired) {
      return consent != MotionParentalConsent.approved;
    }
    return band == MotionAgeBand.blocked ||
        (band == MotionAgeBand.parentalConsentRequired &&
            consent != MotionParentalConsent.approved);
  }
}

/// Typed reasons a parental consent request was refused by the server.
enum MotionConsentRequestError {
  invalidParentEmail,
  parentEmailIsTeen,
  notRequired,
  alreadyApproved,
  tooSoon,
  dailyLimit,
  mailUnavailable,

  // Appended in 0.9.0: existing indexes stay stable.
  invalidDeviceToken,
  alreadyDecided,
}

class MotionConsentRequestRefused implements Exception {
  const MotionConsentRequestRefused(this.reason);
  final MotionConsentRequestError reason;

  @override
  String toString() => 'MotionConsentRequestRefused(${reason.name})';
}

/// Remote deletion succeeded, but this device could not clear its own files.
/// The server receipt lets the app retry cleanup when it next opens online.
class MotionLocalCleanupPending implements Exception {
  const MotionLocalCleanupPending();
}

/// A host that wraps the client throws this from `signUpWithAge` or
/// `recordAgeDeclaration` when "under 13" was answered on this device before
/// (O2-057), and for no other reason: the page says exactly that. Nothing was
/// sent.
class MotionAgeAnswerRefused implements Exception {
  const MotionAgeAnswerRefused();
}

/// The server did not accept the password given to `confirmPassword`.
class MotionPasswordRefused implements Exception {
  const MotionPasswordRefused();
}

/// Signs in with e-mail and password apart from the app's own session and
/// returns the id of the account the server answered with.
typedef MotionPasswordProof =
    Future<String?> Function({required String email, required String password});

/// A thin client around Supabase Auth and the RLS-protected Motion tables.
///
/// Initialize Supabase once in the host app with the same Motion project URL
/// and publishable key. Never put a service-role key in a mobile build.
///
/// Every network method has one total deadline. Reads throw
/// [TimeoutException]; a mutation without a definite server answer throws
/// [MotionOperationUnknown]. Nothing here retries a mutation automatically.
class MotionAccountClient {
  MotionAccountClient({
    required SupabaseClient supabase,
    required this.app,
    required this.emailRedirectTo,
    Future<bool> Function(String userId)? deletionReceipt,
    this.operationTimeout = const Duration(seconds: 20),
    this.readTimeout = const Duration(seconds: 10),
    this.membershipCache,
    MotionPasswordProof? passwordProof,
  }) : _supabase = supabase,
       _passwordProof = passwordProof,
       _deletionReceipt = deletionReceipt;

  final SupabaseClient _supabase;
  final MotionPasswordProof? _passwordProof;
  SupabaseClient get supabase => _supabase;
  final MotionApp app;
  final String emailRedirectTo;
  // The runtime's anonymous receipt probe. It reads the same server receipt
  // that independent cleanup uses; the page never builds a second client.
  final Future<bool> Function(String userId)? _deletionReceipt;

  /// The receipt probe, so a host wrapper that `extends` this client can pass
  /// `deletionReceipt: original.deletionReceipt` (and the same timeouts) to
  /// `super` and keep lost-reply deletion readback.
  Future<bool> Function(String userId)? get deletionReceipt => _deletionReceipt;

  /// Total budget for one mutation, including SDK preflight and decoding.
  final Duration operationTimeout;

  /// Total budget for one read (profile, membership, deletion receipt).
  final Duration readTimeout;

  /// Opt-in membership cache (null: every read asks the server, as before). A
  /// host wrapper that `extends` this client passes it on to `super`.
  final MotionMembershipCache? membershipCache;

  User? get currentUser => _supabase.auth.currentUser;
  Stream<AuthState> get authChanges => _supabase.auth.onAuthStateChange;

  /// Runs one mutation under [operationTimeout]. Only a definite server
  /// rejection propagates as-is; a timeout or transport loss is unknown.
  Future<T> _mutation<T>(
    MotionAccountOperation operation,
    Future<T> Function(MotionDeadline deadline) send,
  ) async {
    final deadline = MotionDeadline(operationTimeout);
    try {
      return await deadline.race(Future.sync(() => send(deadline)));
    } catch (error) {
      if (motionServerRejected(error)) rethrow;
      if (error is ArgumentError || error is AuthSessionMissingException) {
        rethrow; // Local precondition: nothing was dispatched.
      }
      throw MotionOperationUnknown(operation);
    } finally {
      deadline.close();
    }
  }

  Future<T> _read<T>(Future<T> Function(MotionDeadline deadline) read) async {
    final deadline = MotionDeadline(readTimeout);
    try {
      return await deadline.race(Future.sync(() => read(deadline)));
    } finally {
      deadline.close();
    }
  }

  // Auth mutations expose no per-request abort. The deadline bounds only this
  // caller's wait; a late SDK reply can still publish a Session/event, which
  // the runtime proof and owner fences handle like any other Auth change.
  Future<AuthResponse> signUp({
    required String email,
    required String password,
  }) => _mutation(
    MotionAccountOperation.signUp,
    (_) => _supabase.auth.signUp(
      email: email.trim(),
      password: password,
      emailRedirectTo: emailRedirectTo,
    ),
  );

  /// Sign-up with the neutral age screen result. The server stores it once
  /// and rejects an under-13 declaration; only `YYYY-MM`, country and policy
  /// version are sent, and Auth metadata is stripped after capture. A separate
  /// method keeps existing [signUp] overrides in host wrappers source-compatible.
  Future<AuthResponse> signUpWithAge({
    required String email,
    required String password,
    required MotionAgeDeclaration age,
  }) => _mutation(
    MotionAccountOperation.signUp,
    (_) => _supabase.auth.signUp(
      email: email.trim(),
      password: password,
      emailRedirectTo: emailRedirectTo,
      data: {'motion_age': age.toJson()},
    ),
  );

  Future<AuthResponse> signIn({
    required String email,
    required String password,
  }) => _mutation(
    MotionAccountOperation.signIn,
    (_) => _supabase.auth.signInWithPassword(
      email: email.trim(),
      password: password,
    ),
  );

  /// An empty or malformed address fails locally with [AuthException]; no
  /// request reaches Auth.
  Future<void> sendPasswordReset(String email) async {
    _requireDeliverable(email);
    return _mutation(
      MotionAccountOperation.passwordReset,
      (_) => _supabase.auth.resetPasswordForEmail(
        email.trim(),
        redirectTo: emailRedirectTo,
      ),
    );
  }

  /// As [sendPasswordReset]: a malformed address never reaches Auth.
  Future<void> resendConfirmation(String email) async {
    _requireDeliverable(email);
    return _mutation(MotionAccountOperation.resendConfirmation, (_) async {
      await _supabase.auth.resend(
        type: OtpType.signup,
        email: email.trim(),
        emailRedirectTo: emailRedirectTo,
      );
    });
  }

  static void _requireDeliverable(String email) {
    if (!motionEmailLooksDeliverable(email)) {
      throw const AuthException('Email address required');
    }
  }

  Future<UserResponse> updatePassword(String password) => _mutation(
    MotionAccountOperation.updatePassword,
    (_) => _supabase.auth.updateUser(UserAttributes(password: password)),
  );

  /// The SDK discards the in-memory Session before contacting the server.
  /// [MotionOperationUnknown] then means this device is signed out locally
  /// while remote revocation is unconfirmed; check [currentUser].
  Future<void> signOut() => _mutation(
    MotionAccountOperation.signOut,
    (_) => _supabase.auth.signOut(),
  );

  /// Asks the server whether [password] belongs to the signed-in account.
  ///
  /// The session of the app stays as it is: the answer comes from a separate
  /// sign-in whose session is not kept. A wrong password throws
  /// [MotionPasswordRefused]; no answer, or any other refusal, throws that
  /// error. The account page calls this before [deleteCommonAccount].
  Future<void> confirmPassword(String password) async {
    final user = _requireUser();
    final email = user.email;
    if (email == null || email.isEmpty) {
      throw const AuthException('Email address required');
    }
    final deadline = MotionDeadline(operationTimeout);
    try {
      final proof = _passwordProof ?? _separateSignIn;
      final confirmed = await deadline.race(
        Future.sync(() => proof(email: email, password: password)),
      );
      if (confirmed != user.id) throw const MotionPasswordRefused();
    } on AuthException catch (error) {
      if (error.code == 'invalid_credentials') {
        throw const MotionPasswordRefused();
      }
      rethrow;
    } finally {
      deadline.close();
    }
  }

  Future<String?> _separateSignIn({
    required String email,
    required String password,
  }) async {
    final rest = _supabase.rest.url;
    final auth = GoTrueClient(
      url: '${rest.substring(0, rest.length - '/rest/v1'.length)}/auth/v1',
      headers: Map.of(_supabase.auth.headers),
      autoRefreshToken: false,
    );
    try {
      final answer = await auth.signInWithPassword(
        email: email,
        password: password,
      );
      final token = answer.session?.accessToken;
      // Asks the server to end the session of this check, not the one of the
      // app. Best effort and not waited for.
      if (token != null) {
        auth.admin.signOut(token, scope: SignOutScope.local).ignore();
      }
      return answer.user?.id;
    } finally {
      auth.dispose();
    }
  }

  /// Deletes the common identity across all five apps. The host app must
  /// remove its own local journal after this method confirms deletion, and explain
  /// that store subscriptions are managed in Apple/Google account settings.
  ///
  /// When the reply is lost or times out, the client reads the anonymous
  /// deletion receipt once. Only a positive receipt for the captured UUID is
  /// treated as confirmation; false, timeout or error throws
  /// [MotionOperationUnknown] and keeps every local file. A 4xx reply is a
  /// definite rejection. Remote deletion is never rolled back by a timeout.
  ///
  /// When the host keeps the last confirmation, that record is cleared before
  /// the request is sent, so that a lost answer cannot leave a deleted account
  /// open for a start without a network. If the device cannot clear it, nothing
  /// is sent and this throws a [StateError].
  Future<void> deleteCommonAccount({
    Future<void> Function(String userId)? afterRemoteDelete,
  }) async {
    final user = _requireUser();
    if (_supabase.auth.currentSession == null) {
      throw const AuthException('Sign in required');
    }
    // Fresh-session proof (OST-093): the deletion is sent with a token minted
    // just now. The refresh shares the operation's single deadline. Nothing has
    // been sent yet, so a definite 4xx rejection is rethrown as is; offline,
    // timeout or any unclear failure is reported as unknown and never sends
    // the deletion request.
    final deadline = MotionDeadline(operationTimeout);
    final Session? initiatingSession;
    try {
      final refreshed = await deadline.race(_supabase.auth.refreshSession());
      initiatingSession = refreshed.session ?? _supabase.auth.currentSession;
    } catch (error) {
      deadline.close();
      if (motionServerRejected(error)) rethrow;
      throw const MotionOperationUnknown(MotionAccountOperation.deleteAccount);
    }
    final token = initiatingSession?.accessToken;
    if (token == null ||
        token.isEmpty ||
        initiatingSession?.user.id != user.id) {
      deadline.close();
      throw const AuthException('Sign in required');
    }
    final confirmations = motionConfirmationKeepers[_supabase];
    if (confirmations != null) {
      try {
        await deadline.raceWithin(
          const Duration(seconds: 5),
          confirmations.beforeDeletion(user.id),
          onDevice: true,
        );
      } catch (_) {
        confirmations.deletionDidNotHappen(user.id);
        deadline.close();
        throw StateError('Account deletion was not sent: record not cleared');
      }
    }
    FunctionResponse? response;
    Object? dispatchError;
    try {
      response = await deadline.race(
        _supabase.functions.invoke(
          'motion-delete-account',
          // Encoding and dispatch may yield while another auth callback arrives.
          // This authorization belongs to the account that requested deletion.
          headers: {'Authorization': 'Bearer $token'},
          body: {'confirmation': 'DELETE', 'expectedUserId': user.id},
          abortSignal: deadline.signal,
        ),
      );
    } catch (error) {
      dispatchError = error;
    } finally {
      deadline.close();
    }
    if (dispatchError != null) {
      if (motionServerRejected(dispatchError)) {
        // 401: the account may be gone already. 408: a gateway gave up waiting.
        if (dispatchError case FunctionException(
          :final status,
        ) when status != 401 && status != 408) {
          confirmations?.deletionDidNotHappen(user.id);
        }
        throw StateError('Account deletion was rejected by the server');
      }
      if (!await _deletionReceiptConfirms(user.id)) {
        throw const MotionOperationUnknown(
          MotionAccountOperation.deleteAccount,
        );
      }
    } else if (response!.status != 200 ||
        response.data is! Map ||
        response.data['deleted'] != true ||
        response.data['userId'] != user.id) {
      throw StateError('Account deletion was not confirmed by the server');
    }
    Object? localCleanupError;
    try {
      await afterRemoteDelete?.call(user.id);
    } catch (error) {
      localCleanupError = error;
    } finally {
      if (currentUser?.id == user.id &&
          identical(_supabase.auth.currentSession, initiatingSession) &&
          _supabase.auth.currentSession?.accessToken == token) {
        try {
          await _supabase.auth.signOut(scope: SignOutScope.local);
        } catch (_) {
          // GoTrue may reject /logout after the server deleted the user.
          // The receipt retries any failed local cleanup on the next launch.
        }
      }
    }
    if (localCleanupError != null) {
      throw const MotionLocalCleanupPending();
    }
  }

  Future<bool> _deletionReceiptConfirms(String userId) async {
    final probe = _deletionReceipt;
    if (probe == null) return false;
    try {
      return await _read((_) => probe(userId)) == true;
    } catch (_) {
      return false; // Unavailable is not a negative receipt; it stays unknown.
    }
  }

  /// One bounded read. The abort signal stops PostgREST's own GET retries and
  /// releases the request; the outer race also bounds the Auth token preflight.
  Future<Map<String, dynamic>?> loadProfile() async {
    final user = _requireUser();
    return _read(
      (deadline) => _supabase
          .from('motion_profiles')
          .select('user_id,display_name,created_at,updated_at')
          .eq('user_id', user.id)
          .maybeSingle()
          .abortSignal(deadline.signal),
    );
  }

  /// A lost upsert reply throws [MotionOperationUnknown]. The write is
  /// last-write-wins with a fresh timestamp: a later equal profile read shows
  /// the current state, not an exactly-once acknowledgement of this call.
  Future<void> saveDisplayName(String name) async {
    final user = _requireUser();
    final trimmed = name.trim();
    if (trimmed.length > 80) {
      throw ArgumentError.value(name, 'name', 'Maximum 80 characters');
    }
    await _mutation(
      MotionAccountOperation.saveProfile,
      (deadline) => _supabase
          .from('motion_profiles')
          .upsert({
            'user_id': user.id,
            'display_name': trimmed,
            'updated_at': DateTime.now().toUtc().toIso8601String(),
          })
          .abortSignal(deadline.signal),
    );
  }

  /// Reads the signed-in account's age declaration and consent state.
  Future<MotionAgeStatus> ageStatus() async {
    final user = _requireUser();
    return _read((deadline) async {
      final declaration = await _supabase
          .from('motion_age_declarations')
          .select('birth_year_month,country,policy_version')
          .eq('user_id', user.id)
          .maybeSingle()
          .abortSignal(deadline.signal);
      final consent = await _supabase
          .from('motion_parental_consents')
          .select('status')
          .eq('user_id', user.id)
          .maybeSingle()
          .abortSignal(deadline.signal);
      return MotionAgeStatus(
        declaration: MotionAgeDeclaration.fromJson(declaration),
        consent: switch (consent?['status']) {
          'pending' => MotionParentalConsent.pending,
          'approved' => MotionParentalConsent.approved,
          'denied' => MotionParentalConsent.denied,
          'expired' => MotionParentalConsent.expired,
          'withdrawn' => MotionParentalConsent.withdrawn,
          _ => MotionParentalConsent.none,
        },
      );
    });
  }

  /// One-time declaration for an account without one. Returns the server's
  /// band. An under-13 declaration is refused with [PostgrestException]
  /// code `P0013`; a second declaration with `23505`.
  Future<MotionAgeBand> recordAgeDeclaration(
    MotionAgeDeclaration declaration,
  ) async {
    _requireUser();
    final band = await _mutation(
      MotionAccountOperation.declareAge,
      (deadline) => _supabase
          .rpc(
            'motion_record_age_declaration',
            params: {
              'p_birth_year_month': declaration.birthYearMonth,
              'p_country': declaration.countryCode,
              'p_policy_version': declaration.policyVersion,
            },
          )
          .abortSignal(deadline.signal),
    );
    return switch (band) {
      'parental_consent_required' => MotionAgeBand.parentalConsentRequired,
      'teen' => MotionAgeBand.teen,
      'adult' => MotionAgeBand.adult,
      _ => throw StateError('Unexpected age band'),
    };
  }

  /// Mails one approval link to the parent/guardian. A lost reply is
  /// [MotionOperationUnknown] (a mail may still arrive); a refusal is
  /// [MotionConsentRequestRefused]. The address is not stored in clear.
  Future<void> requestParentalConsent({
    required String parentEmail,
    required String locale,
  }) async {
    _requireUser();
    final token = _supabase.auth.currentSession?.accessToken;
    if (token == null || token.isEmpty) {
      throw const AuthException('Sign in required');
    }
    try {
      await _mutation(
        MotionAccountOperation.parentalConsent,
        (deadline) => _supabase.functions.invoke(
          'motion-parental-consent',
          headers: {'Authorization': 'Bearer $token'},
          body: {
            'action': 'request',
            'parentEmail': parentEmail.trim(),
            'locale': locale,
          },
          abortSignal: deadline.signal,
        ),
      );
    } on FunctionException catch (error) {
      final reason = _consentReason(error);
      if (reason != null) throw MotionConsentRequestRefused(reason);
      rethrow;
    } on MotionOperationUnknown {
      rethrow;
    }
  }

  static MotionConsentRequestError? _consentReason(FunctionException error) {
    final code = error.details is Map ? error.details['error'] : null;
    return switch (code) {
      'invalid_parent_email' => MotionConsentRequestError.invalidParentEmail,
      'parent_email_is_teen' => MotionConsentRequestError.parentEmailIsTeen,
      'consent_not_required' => MotionConsentRequestError.notRequired,
      'already_approved' => MotionConsentRequestError.alreadyApproved,
      'invalid_device_token' => MotionConsentRequestError.invalidDeviceToken,
      'already_decided' => MotionConsentRequestError.alreadyDecided,
      'too_soon' => MotionConsentRequestError.tooSoon,
      'daily_limit' => MotionConsentRequestError.dailyLimit,
      'mail_unavailable' => MotionConsentRequestError.mailUnavailable,
      _ => null,
    };
  }

  /// Under-13 sign-up after the parent approved this device's token. Sends
  /// the declaration plus the raw wait token as Auth metadata (TLS); the
  /// server digests and consumes the token, strips the metadata, and refuses
  /// (`P0013`) without an approval. A separate method keeps host overrides of
  /// [signUpWithAge] source-compatible.
  Future<AuthResponse> signUpUnderThirteen({
    required String email,
    required String password,
    required MotionAgeDeclaration age,
    required String deviceConsentToken,
  }) {
    if (!MotionDeviceConsentToken.isWellFormed(deviceConsentToken)) {
      // Never echo the value: it is a bearer-like secret.
      throw ArgumentError('deviceConsentToken is not well formed');
    }
    return _mutation(
      MotionAccountOperation.signUp,
      (_) => _supabase.auth.signUp(
        email: email.trim(),
        password: password,
        emailRedirectTo: emailRedirectTo,
        data: {
          'motion_age': {
            ...age.toJson(),
            'device_consent_token': deviceConsentToken,
          },
        },
      ),
    );
  }

  /// Starts parental consent for a child who has no account yet: mails one
  /// approval link to the parent. No user session is involved and nothing
  /// about the child (age, birth date, country, e-mail) is sent. A refusal
  /// is [MotionConsentRequestRefused] (including 429 `tooSoon`/`dailyLimit`);
  /// a lost reply is [MotionOperationUnknown]. A malformed token is refused
  /// locally. A reply that is not a well-formed `pending` never grants.
  ///
  /// The SDK may attach the signed-in user's JWT (or the public key). The
  /// server ignores `Authorization` for this action, never logs it and never
  /// links it to an identity; that guarantee lives in the server edge
  /// function, not in this client.
  Future<MotionDeviceConsentStatus> requestDeviceConsent({
    required String deviceToken,
    required String parentEmail,
    required String locale,
  }) async {
    if (!MotionDeviceConsentToken.isWellFormed(deviceToken)) {
      throw const MotionConsentRequestRefused(
        MotionConsentRequestError.invalidDeviceToken,
      );
    }
    // A definite refusal (including 503 `mail_unavailable`, where no mail
    // left) is decided inside the mutation: `_mutation` alone would turn a
    // 5xx into "unknown".
    final outcome = await _mutation<Object>(
      MotionAccountOperation.deviceConsent,
      (deadline) async {
        try {
          return await _supabase.functions.invoke(
            'motion-parental-consent',
            body: {
              'action': 'request_device',
              'deviceToken': deviceToken,
              'parentEmail': parentEmail.trim(),
              'locale': locale,
            },
            abortSignal: deadline.signal,
          );
        } on FunctionException catch (error) {
          final reason = _consentReason(error);
          if (reason == null) rethrow;
          return reason;
        }
      },
    );
    if (outcome is MotionConsentRequestError) {
      throw MotionConsentRequestRefused(outcome);
    }
    final response = outcome as FunctionResponse;
    final status = _parseDeviceStatus(response.status, response.data);
    return status.state == MotionParentalConsent.pending
        ? status
        : const MotionDeviceConsentStatus.unavailable();
  }

  /// Reads the parent decision for [deviceToken] (no session needed). Any
  /// failure, timeout, malformed or unknown answer is
  /// [MotionDeviceConsentStatus.unavailable]; this never throws and never
  /// allows an account by itself. As for [requestDeviceConsent], the server
  /// ignores any `Authorization` the SDK attaches; that guarantee is the
  /// edge function's.
  Future<MotionDeviceConsentStatus> deviceConsentStatus(
    String deviceToken,
  ) async {
    if (!MotionDeviceConsentToken.isWellFormed(deviceToken)) {
      return const MotionDeviceConsentStatus.unavailable();
    }
    try {
      final response = await _read(
        (deadline) => _supabase.functions.invoke(
          'motion-parental-consent',
          body: {'action': 'status', 'deviceToken': deviceToken},
          abortSignal: deadline.signal,
        ),
      );
      return _parseDeviceStatus(response.status, response.data);
    } catch (_) {
      return const MotionDeviceConsentStatus.unavailable();
    }
  }

  static MotionDeviceConsentStatus _parseDeviceStatus(
    int httpStatus,
    Object? data,
  ) {
    const unavailable = MotionDeviceConsentStatus.unavailable();
    if (httpStatus != 200 || data is! Map) return unavailable;
    final state = switch (data['status']) {
      'none' => MotionParentalConsent.none,
      'pending' => MotionParentalConsent.pending,
      'approved' => MotionParentalConsent.approved,
      'denied' => MotionParentalConsent.denied,
      'expired' => MotionParentalConsent.expired,
      _ => null,
    };
    if (state == null) return unavailable;
    DateTime? when(Object? value) =>
        value is String ? DateTime.tryParse(value) : null;
    return MotionDeviceConsentStatus(
      state: state,
      expiresAt: when(data['expiresAt']),
      decidedAt: when(data['decidedAt']),
    );
  }

  /// Refreshes each currently granting purchase with its store before
  /// answering. Network/provider errors propagate so the UI can retry; an old
  /// database row never becomes an implicit success during an outage.
  ///
  /// With a [membershipCache] one server answer is reused for its TTL, and the
  /// last verified ACTIVE answer opens paid content for its offline grace when
  /// the server cannot be reached (never after a definite 401/403). Without
  /// one every call asks the server, as it always did.
  Future<MotionMembershipStatus> membershipStatus() =>
      _membership(force: false);

  Future<MotionMembershipStatus> _membership({required bool force}) async {
    final cache = membershipCache;
    if (cache == null) return _fetchMembership();
    final userId = _requireUser().id;
    final key = '$userId|${app.name}';
    if (!force) {
      final entry = await cache._lookup(userId, app.name);
      // The account may have changed while the store was read: whatever was
      // found (or asked next) must not be handed to, or filed under, anyone
      // else.
      if (currentUser?.id != userId) {
        throw StateError('The account changed while the membership was read');
      }
      if (entry != null && cache._fresh(entry)) {
        return _fromRecord(entry.record);
      }
      final running = cache._inFlight[key];
      if (running != null) return running;
    }
    final epoch = cache._epoch;
    final id = ++cache._requests;
    late final Future<MotionMembershipStatus> request;
    request = _askServer(cache, userId, epoch, id).whenComplete(() {
      if (identical(cache._inFlight[key], request)) {
        cache._inFlight.remove(key);
      }
    });
    cache._inFlight[key] = request;
    return request;
  }

  Future<MotionMembershipStatus> _askServer(
    MotionMembershipCache cache,
    String userId,
    int epoch,
    int request,
  ) async {
    try {
      final fetched = await _fetchMembership();
      final record = MotionMembershipRecord(
        userId: userId,
        app: app.name,
        active: fetched.active,
        anyActive: fetched.anyActive,
        verifiedAt: cache.clock(),
        recommendedMinVersion: fetched.recommendedMinVersion,
      );
      cache._remember(record, epoch, request);
      return MotionMembershipStatus(
        active: record.active,
        anyActive: record.anyActive,
        verifiedAt: record.verifiedAt,
        recommendedMinVersion: record.recommendedMinVersion,
      );
    } catch (error) {
      // "Could not verify" is not "no membership": the last verified ACTIVE
      // answer of this very account stays valid for the offline grace. A
      // definite denial, an answer that did not verify, a changed account and
      // an expired grace are errors.
      if (_membershipOutage(error) && currentUser?.id == userId) {
        final entry = await cache._lookup(userId, app.name);
        final record = entry?.record;
        if (record != null && record.active && cache._withinGrace(record)) {
          return _fromRecord(record);
        }
      }
      rethrow;
    }
  }

  static bool _membershipOutage(Object error) {
    if (error is AuthException || error is StateError) return false;
    if (error is FunctionException &&
        (error.status == 401 || error.status == 403)) {
      return false;
    }
    return true;
  }

  static MotionMembershipStatus _fromRecord(MotionMembershipRecord record) =>
      MotionMembershipStatus(
        active: record.active,
        anyActive: record.anyActive,
        verifiedAt: record.verifiedAt,
        fromCache: true,
        recommendedMinVersion: record.recommendedMinVersion,
      );

  Future<MotionMembershipStatus> _fetchMembership() async {
    final userId = _requireUser().id;
    final initiatingSession = _supabase.auth.currentSession;
    final token = initiatingSession?.accessToken;
    if (token == null || token.isEmpty) {
      throw const AuthException('Sign in required');
    }
    // A timeout throws; unknown never grants access. Aborting the request
    // does not stop provider/DB work the Edge Function already started.
    final response = await _read(
      (deadline) => _supabase.functions.invoke(
        'motion-check-membership',
        headers: {'Authorization': 'Bearer $token'},
        body: {'appId': app.name},
        abortSignal: deadline.signal,
      ),
    );
    final result = response.data;
    if (currentUser?.id != userId ||
        !identical(_supabase.auth.currentSession, initiatingSession) ||
        _supabase.auth.currentSession?.accessToken != token ||
        response.status != 200 ||
        result is! Map ||
        result['active'] is! bool ||
        result['anyActive'] is! bool ||
        (result['active'] == true && result['anyActive'] != true)) {
      throw StateError('Membership response was not verified');
    }
    return MotionMembershipStatus(
      active: result['active'] as bool,
      anyActive: result['anyActive'] as bool,
      // Advisory and additive (OST-204): absent or malformed is null and never
      // spoils the verified answer above.
      recommendedMinVersion: MotionRecommendedMinVersion.fromJson(
        result['recommendedMinVersion'],
      ),
    );
  }

  Future<bool> hasActiveMembership() async => (await membershipStatus()).active;

  /// Like [membershipStatus] but always asks the server (and refreshes the
  /// cache). For the moment right after a purchase or a restore, before a
  /// payment sheet opens, and for the background verification of an app start.
  /// While the server cannot be reached it may still answer from the offline
  /// grace: check [MotionMembershipStatus.fromCache] when only a fresh answer
  /// will do. Without a cache this is [membershipStatus] itself.
  Future<MotionMembershipStatus> refreshMembershipStatus() =>
      membershipCache == null ? membershipStatus() : _membership(force: true);

  /// Makes the next [membershipStatus] ask the server. Call it when a purchase
  /// or restore was verified. It makes the remembered answer stale; it does
  /// not delete it (the answer stays as the evidence for the offline grace):
  /// use [clearMembershipCache] when the account signs out or is deleted.
  void invalidateMembershipCache() => membershipCache?.invalidate();

  /// Forgets the remembered answer, in memory and in the cache's store. Call it
  /// when the account signs out or is deleted. Harmless without a cache.
  Future<void> clearMembershipCache() async {
    await membershipCache?.clear();
  }

  /// The last server-verified answer for the signed-in account, never older
  /// than [MotionMembershipCache.offlineGrace], without any network call; null
  /// when there is none (or no cache). Lets a host open content at once and
  /// verify in the background. A remembered "no" is returned too: look at
  /// [MotionMembershipStatus.active], not at whether anything came back.
  Future<MotionMembershipStatus?> cachedMembershipStatus() async {
    final cache = membershipCache;
    final userId = currentUser?.id;
    if (cache == null || userId == null) return null;
    final entry = await cache._lookup(userId, app.name);
    if (currentUser?.id != userId) return null;
    if (entry == null || !cache._withinGrace(entry.record)) return null;
    return _fromRecord(entry.record);
  }

  User _requireUser() {
    final user = currentUser;
    if (user == null) throw const AuthException('Sign in required');
    return user;
  }
}
