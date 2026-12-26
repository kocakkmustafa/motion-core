import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:flutter/widgets.dart';
import 'package:supabase_flutter/supabase_flutter.dart';

import 'auth_callback_error.dart';
import 'auth_callback_failure.dart';
import 'motion_account_client.dart';
import 'motion_account_deadline.dart';
import 'motion_auth_callback.dart';
import 'motion_last_confirmation.dart';
import 'motion_session_restore_order.dart';

enum MotionIdentityPhase { signedOut, verifying, verified, unavailable }

/// Supabase Auth options of the Motion account (OST-058). [sessionStorage] is
/// OPT-IN: null leaves `localStorage` unset, so Supabase keeps its own default
/// storage exactly as before. Only a host that passes one changes where the
/// session is persisted.
@visibleForTesting
FlutterAuthClientOptions motionAuthOptions({
  required Uri redirect,
  LocalStorage? sessionStorage,
}) {
  return FlutterAuthClientOptions(
    authFlowType: AuthFlowType.pkce,
    detectSessionInUriPredicate: (uri) => isMotionAuthCallback(uri, redirect),
    localStorage: sessionStorage,
  );
}

class _IdentityVerificationNotifier extends ChangeNotifier {
  int _pulseDepth = 0;
  bool _closeRequested = false;
  bool _closed = false;

  void pulse() {
    if (_closeRequested) return;
    _pulseDepth++;
    try {
      notifyListeners();
    } finally {
      _pulseDepth--;
      _closeWhenIdle();
    }
  }

  void close() {
    if (_closeRequested) return;
    _closeRequested = true;
    _closeWhenIdle();
  }

  void _closeWhenIdle() {
    if (!_closeRequested || _pulseDepth != 0 || _closed) return;
    _closed = true;
    super.dispose();
  }
}

/// Public value notifications may synchronously retire their owning runtime.
class _OwnedValueNotifier<T> extends ValueNotifier<T> {
  _OwnedValueNotifier(super.value);
  int _depth = 0;
  bool _closing = false;
  bool _closed = false;

  @override
  set value(T next) {
    if (_closing) return;
    super.value = next;
  }

  @override
  void notifyListeners() {
    if (_closing) return;
    _depth++;
    try {
      super.notifyListeners();
    } finally {
      _depth--;
      _closeWhenIdle();
    }
  }

  void close() {
    _closing = true;
    _closeWhenIdle();
  }

  void _closeWhenIdle() {
    if (!_closing || _depth != 0 || _closed) return;
    _closed = true;
    super.dispose();
  }
}

/// Package-internal access for the gate. An Expando instead of members: hosts
/// implement [MotionAccountRuntime] in their tests, and a new member would
/// reach those doubles. An unknown runtime simply has no answer here.
final Expando<MotionAccountRuntime> _realRuntimes = Expando();

/// Starts a check when the current Session replaced the checked one unseen.
void motionCheckReplacedSession(MotionAccountRuntime runtime) =>
    _realRuntimes[runtime]?._checkReplacedSession();

/// Whether the current Session has its own accepted proof and came in place
/// without any Auth event (the SDK's own restore at the start does this).
bool motionReplacedWithoutEvent(MotionAccountRuntime runtime) {
  final real = _realRuntimes[runtime];
  return real != null &&
      real.isCurrentSessionVerified &&
      !identical(real._client.auth.currentSession, real._announcedSession);
}

/// Whether [error] only says that the server could not be reached, while the
/// open person is the one it confirmed before.
bool motionStaysOpen(MotionAccountRuntime runtime, Object error) =>
    _realRuntimes[runtime]?._staysOpenNow(error) ?? false;

/// One small bootstrap for every Motion app. Hosts only need this package;
/// the publishable key is public configuration, never a service-role secret.
class MotionAccountRuntime with WidgetsBindingObserver {
  MotionAccountRuntime._(
    this.account,
    this._client,
    this._onDeletedAccount,
    this._localAccountIds,
    this._wasAccountDeleted,
    this._receiptClient,
    this._receiptRetryDelay,
    this._identityVerificationTimeout,
    this._identityTotalTimeout,
    this._receiptReadTimeout,
    this._reconcileTimeout,
    this._guestTimeout,
    this._outageRecheck,
    Duration? replacementWatch,
    this._lastConfirmation,
    String? confirmedUserId,
  ) : _userId = _OwnedValueNotifier<String?>(null),
      _phase = _OwnedValueNotifier<MotionIdentityPhase>(
        _client.auth.currentUser == null
            ? MotionIdentityPhase.signedOut
            : MotionIdentityPhase.verifying,
      ),
      _passwordRecovery = _OwnedValueNotifier<bool>(false),
      _callbackFailure = _OwnedValueNotifier<MotionAuthCallbackFailure?>(null) {
    _realRuntimes[this] = this;
    motionConfirmationKeepers[_client] = _lastConfirmation;
    _observedSession = _client.auth.currentSession;
    _announcedSession = _observedSession;
    _membershipOwner = _client.auth.currentUser?.id;
    _openUserId = _membershipOwner;
    // Confirmed in an earlier run, not long ago: without any answer now, the
    // person counts as known. An answer decides as always.
    if (confirmedUserId == _openUserId) _knownUserId = confirmedUserId;
    _subscription = _client.auth.onAuthStateChange.listen(
      (state) {
        if (_disposed) return;
        if (!_followsOpenSession(state)) {
          _observeCurrentSession();
          unawaited(_discardSession(state.session!));
          return;
        }
        if (state.session != null) _announcedSession = state.session;
        _observeCurrentSession();
        if (_disposed) return;
        if (state.event == AuthChangeEvent.signedIn ||
            state.event == AuthChangeEvent.passwordRecovery ||
            (state.event == AuthChangeEvent.initialSession &&
                state.session != null)) {
          _callbackFailure.value = null;
        }
        if (_disposed) return;
        _syncMembershipOwner(
          signedOut: state.event == AuthChangeEvent.signedOut,
        );
        if (state.event == AuthChangeEvent.signedOut) {
          _verificationGeneration++;
          _clearIdentityProof();
          _knownUserId = null;
          _lastConfirmation?.forget();
          _userId.value = null;
          _phase.value = MotionIdentityPhase.signedOut;
          _notifyIdentityVerification();
          if (_disposed) return;
          unawaited(_reconcileWithoutUnhandledError());
        } else if (state.event == AuthChangeEvent.initialSession ||
            state.event == AuthChangeEvent.signedIn ||
            state.event == AuthChangeEvent.tokenRefreshed ||
            state.event == AuthChangeEvent.passwordRecovery ||
            state.event == AuthChangeEvent.userUpdated) {
          unawaited(_verifyWithoutUnhandledError());
        }
        if (_disposed) return;
        if (state.event == AuthChangeEvent.passwordRecovery) {
          _recoveryUserId = _client.auth.currentUser?.id;
          _passwordRecovery.value = true;
        } else if (state.event == AuthChangeEvent.signedOut ||
            state.event == AuthChangeEvent.signedIn ||
            state.event == AuthChangeEvent.userUpdated ||
            _client.auth.currentUser?.id != _recoveryUserId) {
          _recoveryUserId = null;
          _passwordRecovery.value = false;
        }
      },
      onError: (Object error, StackTrace __) {
        if (_disposed) return;
        if (isCallbackAuthError(error)) {
          _callbackFailure.value = classifyAuthCallbackFailure(
            error as AuthException,
          );
          if (_disposed) return;
        }
        _observeCurrentSession();
        if (_disposed) return;
        _syncMembershipOwner();
        // No answer is not a refusal: the SDK tries again by itself, and a
        // refused renewal arrives as signedOut.
        if (_staysOpenNow(error)) {
          // At a start this error can come instead of the session's own event.
          if (_checkedSession == null) {
            unawaited(_verifyWithoutUnhandledError());
            return;
          }
          return _checkReplacedSession();
        }
        if (!_isOutage(error) && !isCallbackAuthError(error)) {
          _lastConfirmation?.forget();
        }
        _verificationGeneration++;
        _clearIdentityProof();
        _knownUserId = null;
        _userId.value = null;
        // OST-059: the SDK publishes a failed deep-link code exchange (a foreign
        // or malformed callback link, a missing PKCE verifier) as an AuthException
        // on this stream. That says nothing about the session that is already
        // open, so it must not close the account gate: let the server decide
        // (getUser). A sound session ends verified; an unreachable or
        // contradicting server ends honestly unavailable. Network errors of a
        // person who is not confirmed yet, non-auth errors and a signed-out
        // device keep the old behaviour exactly.
        if (_client.auth.currentUser != null && isCallbackAuthError(error)) {
          _phase.value = MotionIdentityPhase.verifying;
          _notifyIdentityVerification();
          if (_disposed) return;
          unawaited(_verifyWithoutUnhandledError());
          return;
        }
        _phase.value = _client.auth.currentUser == null
            ? MotionIdentityPhase.signedOut
            : MotionIdentityPhase.unavailable;
        _notifyIdentityVerification();
      },
    );
    WidgetsBinding.instance.addObserver(this);
    if (replacementWatch != null && _observedSession != null) {
      _watchForReplacement(replacementWatch);
    }
    unawaited(_reconcileWithoutUnhandledError());
  }

  final MotionAccountClient account;
  final SupabaseClient _client;
  final Future<void> Function(String userId) _onDeletedAccount;
  final Future<Iterable<String>> Function() _localAccountIds;
  final Future<bool> Function(String userId) _wasAccountDeleted;
  final SupabaseClient? _receiptClient;
  final Duration _receiptRetryDelay;
  final Duration _identityVerificationTimeout;
  // One budget covers getUser plus any admitted cleanup/logout it triggers.
  final Duration _identityTotalTimeout;
  // Per-UUID receipt read and the whole reconciliation pass.
  final Duration _receiptReadTimeout;
  final Duration _reconcileTimeout;
  final Duration _guestTimeout;
  final Duration _outageRecheck;
  final LastConfirmationKeeper? _lastConfirmation;
  // Admitted per-UUID cleanup. A UUID's erase runs at most once at a time:
  // identity, receipt and retried passes join the same ticket. A caller's
  // deadline ends only its own wait, never the admitted cleanup.
  final Map<String, Future<void>> _admittedCleanups = {};
  final _OwnedValueNotifier<bool> _cleanupPending = _OwnedValueNotifier<bool>(
    false,
  );
  final _OwnedValueNotifier<String?> _userId;
  final _OwnedValueNotifier<MotionIdentityPhase> _phase;
  final _OwnedValueNotifier<bool> _passwordRecovery;
  final _OwnedValueNotifier<MotionAuthCallbackFailure?> _callbackFailure;
  final _IdentityVerificationNotifier _identityVerification =
      _IdentityVerificationNotifier();
  Session? _acceptedSession;
  String? _acceptedUserId;
  String? _acceptedAccessToken;
  // The person the server confirmed in this run, or shortly before it when the
  // host keeps the last confirmation, and has not refused since. Ends
  // with a refusal, a sign-out, a guest choice and a change of the account.
  String? _knownUserId;
  // Counts the confirmations, so that an older refusal is not used after one.
  int _confirmations = 0;
  // Set while the last check of the open person got no answer.
  Timer? _outageTimer;
  // Observation only: this reference is neither proof nor a host storage epoch.
  Session? _observedSession;
  // The last Session an Auth event carried, and the one last sent for a check.
  Session? _announcedSession;
  Session? _checkedSession;
  // Whose session is open, and whose was closed since their last sign-in.
  String? _openUserId;
  final Set<String> _endedUserIds = {};
  // Generation of the check that is still waiting for its answer, if any.
  int? _runningGeneration;
  // A replaced Session is checked after this short pause. A check started in
  // the meantime (event, retry, host) takes over.
  static const _recheckPause = Duration(milliseconds: 100);
  Timer? _recheckTimer;
  int _recheckCount = 0;
  static const _maxRechecks = 3;
  Timer? _replacementWatch;
  // Whose answer the membership cache may hold: a change from one account to
  // another, and every sign-out, empties it. A record of another account is
  // never served either way (the cache matches the account on every lookup).
  // Only a host that opted into a cache is affected; without one nothing here
  // does anything.
  String? _membershipOwner;
  late final StreamSubscription<AuthState> _subscription;
  int _verificationGeneration = 0;
  String? _recoveryUserId;
  Future<void>? _reconciliation;
  Object? _reconciliationPass;
  Timer? _receiptRetry;
  bool _disposed = false;
  static final RegExp _uuid = RegExp(
    r'^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$',
  );

  @visibleForTesting
  factory MotionAccountRuntime.forTesting({
    required SupabaseClient client,
    required MotionApp app,
    required Future<void> Function(String userId) onDeletedAccount,
    Future<Iterable<String>> Function()? localAccountIds,
    Future<bool> Function(String userId)? wasAccountDeleted,
    Duration receiptRetryDelay = const Duration(minutes: 2),
    Duration identityVerificationTimeout = const Duration(seconds: 10),
    Duration identityTotalTimeout = const Duration(seconds: 20),
    Duration receiptReadTimeout = const Duration(seconds: 10),
    Duration reconcileTimeout = const Duration(seconds: 20),
    Duration guestTimeout = const Duration(seconds: 20),
    Duration operationTimeout = const Duration(seconds: 20),
    MotionMembershipCache? membershipCache,
    Duration? replacementWatch,
    Duration outageRecheck = const Duration(seconds: 30),
    LastConfirmationKeeper? lastConfirmation,
    String? confirmedUserId,
  }) {
    final receipt = wasAccountDeleted ?? (_) async => false;
    return MotionAccountRuntime._(
      MotionAccountClient(
        supabase: client,
        app: app,
        emailRedirectTo: 'com.yulalab.${app.name}://auth/callback',
        deletionReceipt: receipt,
        operationTimeout: operationTimeout,
        readTimeout: receiptReadTimeout,
        membershipCache: membershipCache,
      ),
      client,
      onDeletedAccount,
      localAccountIds ?? () async => const <String>[],
      receipt,
      null,
      receiptRetryDelay,
      identityVerificationTimeout,
      identityTotalTimeout,
      receiptReadTimeout,
      reconcileTimeout,
      guestTimeout,
      outageRecheck,
      replacementWatch,
      lastConfirmation,
      confirmedUserId,
    );
  }

  ValueListenable<String?> get userId => _userId;

  /// True while an admitted, server-confirmed local cleanup is still running
  /// after its caller stopped waiting. Hosts may show "cleanup pending"; this
  /// is never a success receipt and never authority to erase anything else.
  ValueListenable<bool> get localCleanupPending => _cleanupPending;
  ValueListenable<MotionIdentityPhase> get phase => _phase;

  /// Runtime retirement is distinct from a temporarily absent Auth proof.
  /// The final identityVerification notification observes this as true.
  bool get isDisposed => _disposed;

  /// Whether Auth has verified the exact Session that is current now.
  ///
  /// A same-UUID/token replacement has no inherited proof. A valid proof for
  /// the unchanged Session stays usable while an ordinary refresh is pending.
  /// When a check gets no answer at all (no network, server down), the person
  /// confirmed before stays accepted, also with a renewed Session, until the
  /// next answer; see [refreshIdentity].
  /// This is current proof, not evidence that a particular awaited call won.
  bool get isCurrentSessionVerified {
    final current = _client.auth.currentSession;
    return !_disposed &&
        current != null &&
        _acceptedSession != null &&
        identical(current, _acceptedSession) &&
        current.user.id == _acceptedUserId &&
        current.accessToken == _acceptedAccessToken &&
        _userId.value == _acceptedUserId &&
        _phase.value == MotionIdentityPhase.verified;
  }

  /// Notifies after accepted proof, invalidation, or observed replacement.
  ///
  /// Query isCurrentSessionVerified when notified and at admission boundaries.
  /// An eventless external SDK mutation cannot notify until it is observed.
  /// This listenable carries no Session, token, or host storage epoch.
  Listenable get identityVerification => _identityVerification;

  void _clearIdentityProof() {
    _acceptedSession = null;
    _acceptedUserId = null;
    _acceptedAccessToken = null;
  }

  void _accept(Session session) {
    _acceptedSession = session;
    _acceptedUserId = session.user.id;
    _acceptedAccessToken = session.accessToken;
    _observedSession = session;
    _knownUserId = session.user.id;
    _userId.value = session.user.id;
    _phase.value = MotionIdentityPhase.verified;
    _notifyIdentityVerification();
  }

  /// Closes the account until the next accepted proof. After a refusal the
  /// next start without a network does not open it either.
  void _closeUnavailable({bool refused = true}) {
    if (refused) _lastConfirmation?.forget();
    _outageTimer?.cancel();
    _clearIdentityProof();
    _knownUserId = null;
    _userId.value = null;
    _phase.value = MotionIdentityPhase.unavailable;
    _notifyIdentityVerification();
  }

  /// No definite answer about the person: transport failure, 5xx, the end of
  /// the wait, a reply that is not the server's (the page of a public Wi-Fi),
  /// or a server that asks to come back later.
  static bool _isOutage(Object error) =>
      error is AuthRetryableFetchException ||
      error is TimeoutException ||
      error is AuthUnknownException ||
      error is AuthApiException &&
          (error.statusCode == '408' || error.statusCode == '429');

  /// Whether [error] says nothing definite about the person [asked] belongs
  /// to. The refusal of a token past its expiry is about the token only: the
  /// SDK renews the Session, and that answer decides.
  static bool _isNoAnswer(Object error, Session? asked) =>
      _isOutage(error) ||
      asked != null &&
          asked.isExpired &&
          error is AuthException &&
          error.code == 'bad_jwt';

  bool _staysOpen(Object error, Session? asked) =>
      !_disposed &&
      _isNoAnswer(error, asked) &&
      _knownUserId != null &&
      _client.auth.currentUser?.id == _knownUserId;

  bool _staysOpenNow(Object error) =>
      _staysOpen(error, _client.auth.currentSession);

  /// Asks again later, for as long as no answer comes. A Session past its
  /// expiry is not asked for: the SDK renews it, and that answer decides.
  void _recheckAfterOutage() {
    _outageTimer?.cancel();
    _outageTimer = Timer(_outageRecheck, _recheckOutageNow);
  }

  void _recheckOutageNow() {
    _outageTimer?.cancel();
    _outageTimer = null;
    final session = _client.auth.currentSession;
    if (_disposed || session == null || session.user.id != _knownUserId) return;
    if (_runningGeneration == _verificationGeneration) return;
    if (session.isExpired) return _recheckAfterOutage();
    unawaited(_verifyWithoutUnhandledError(explicit: false));
  }

  void _notifyIdentityVerification() {
    if (!_disposed) _identityVerification.pulse();
  }

  /// A first sign-in (nobody before) is not a change: the record on the device
  /// may be that same account's from the last launch, and the cache only ever
  /// serves a record whose account matches the signed-in one.
  void _syncMembershipOwner({bool signedOut = false}) {
    final owner = _client.auth.currentUser?.id;
    final previous = _membershipOwner;
    _membershipOwner = owner;
    if (account.membershipCache == null) return;
    if (signedOut || (previous != null && owner != previous)) {
      unawaited(
        account.clearMembershipCache().catchError((Object _) {
          // Best effort: the cache's own clear() already absorbs store
          // failures, and a forgotten answer is only ever asked for again.
        }),
      );
    }
  }

  void _observeCurrentSession() {
    if (_disposed) return;
    final current = _client.auth.currentSession;
    if (identical(current, _observedSession)) return;
    _observedSession = current;
    if (current?.user.id != _knownUserId) _knownUserId = null;
    _clearIdentityProof();
    _notifyIdentityVerification();
  }

  /// Hosts listen to this even when a recovery callback keeps the same user.
  /// Successful password updates, sign-out, and account changes clear it.
  ValueListenable<bool> get passwordRecovery => _passwordRecovery;
  bool get isPasswordRecovery => _passwordRecovery.value;

  /// OST-094: the class of the last failed auth-callback link (expired,
  /// invalid, access denied), or null. Never the raw server text. Cleared by
  /// [clearCallbackFailure] and by the next successful sign-in.
  ValueListenable<MotionAuthCallbackFailure?> get callbackFailure =>
      _callbackFailure;
  void clearCallbackFailure() {
    if (_disposed) return;
    _callbackFailure.value = null;
  }

  /// An offline user may use guest-only data after discarding the unverified
  /// cached session. Local account files are preserved for a later sign-in.
  Future<void> continueAsGuest() async {
    final leaving = _client.auth.currentUser?.id;
    if (leaving != null) _endedUserIds.add(leaving);
    _lastConfirmation?.forget();
    _verificationGeneration++;
    _clearIdentityProof();
    _knownUserId = null;
    _notifyIdentityVerification();
    if (_disposed) return;
    // The SDK discards the memory Session before remote logout. A stalled
    // logout ends this wait as unknown: no guest success is fabricated, and a
    // later explicit retry completes locally because no token remains.
    final deadline = MotionDeadline(_guestTimeout);
    try {
      await deadline.race(_client.auth.signOut(scope: SignOutScope.local));
    } on TimeoutException {
      throw const MotionOperationUnknown(
        MotionAccountOperation.continueAsGuest,
      );
    } finally {
      deadline.close();
    }
    if (_disposed) return;
    _observeCurrentSession();
    if (_disposed) return;
    if (_client.auth.currentSession != null) {
      throw StateError('Cached Motion session could not be cleared');
    }
    _userId.value = null;
    _phase.value = MotionIdentityPhase.signedOut;
    _notifyIdentityVerification();
  }

  /// Whether [state] is in order: a sign-in event opens a session, every other
  /// event only continues one.
  bool _followsOpenSession(AuthState state) {
    final open = _openUserId;
    final id = state.session?.user.id;
    if (state.event == AuthChangeEvent.signedOut) {
      // The event carries the session of a sign-in that came in between.
      if (open != null && open != id) _endedUserIds.add(open);
      _openUserId = id;
      return true;
    }
    if (id == null) return true;
    if (state.event == AuthChangeEvent.signedIn ||
        state.event == AuthChangeEvent.initialSession ||
        state.event == AuthChangeEvent.passwordRecovery) {
      if (open != null && open != id) _endedUserIds.add(open);
      _endedUserIds.remove(id);
    } else if (_endedUserIds.contains(id)) {
      return false;
    }
    _openUserId = id;
    return true;
  }

  /// Takes [session] off this device again, if it is still the current one.
  Future<void> _discardSession(Session session) async {
    if (!identical(_client.auth.currentSession, session)) return;
    final deadline = MotionDeadline(_guestTimeout);
    try {
      await deadline.race(_client.auth.signOut(scope: SignOutScope.local));
    } catch (_) {
      // The SDK drops the memory Session before it asks the server.
    } finally {
      deadline.close();
    }
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.resumed) {
      _checkReplacedSession();
      if (_outageTimer != null) _recheckOutageNow();
      unawaited(_reconcileWithoutUnhandledError());
    }
  }

  Future<void> _reconcileWithoutUnhandledError() async {
    try {
      await reconcileDeletedLocalAccounts();
      _receiptRetry?.cancel();
      _receiptRetry = null;
    } catch (_) {
      // An offline lookup is inconclusive. Preserve files and retry while the
      // app remains open, including after the network comes back.
      if (!_disposed) {
        _receiptRetry ??= Timer(_receiptRetryDelay, () {
          _receiptRetry = null;
          unawaited(_reconcileWithoutUnhandledError());
        });
      }
    }
  }

  /// Checks only IDs for which this app still owns local files. A normal
  /// sign-out never deletes history; a server deletion receipt does.
  ///
  /// One pass has a total budget. A stalled listing, receipt or cleanup ends
  /// the pass as inconclusive (it throws), releases single-flight and lets the
  /// retry timer run. A receipt read that times out or fails is never a
  /// negative receipt; other UUIDs still progress. An admitted cleanup keeps
  /// running in its per-UUID ticket and a later pass joins it.
  Future<void> reconcileDeletedLocalAccounts() {
    final existing = _reconciliation;
    if (existing != null) return existing;
    final pass = Object();
    final deadline = MotionDeadline(_reconcileTimeout);
    final future = deadline
        .race(_scanDeletedLocalAccounts(pass, deadline))
        .whenComplete(() {
          deadline.close();
          if (identical(_reconciliationPass, pass)) {
            _reconciliationPass = null;
            _reconciliation = null;
          }
        });
    _reconciliationPass = pass;
    _reconciliation = future;
    return future;
  }

  bool _isCurrentPass(Object pass, MotionDeadline deadline) =>
      !_disposed && !deadline.isExpired && identical(_reconciliationPass, pass);

  Future<void> _scanDeletedLocalAccounts(
    Object pass,
    MotionDeadline deadline,
  ) async {
    final ids = await _localAccountIds();
    Object? inconclusive;
    StackTrace? inconclusiveStack;
    for (final id in ids.toSet()) {
      if (!_isCurrentPass(pass, deadline)) return;
      if (!_uuid.hasMatch(id)) continue;
      final bool deleted;
      try {
        deleted = await deadline.raceWithin(
          _receiptReadTimeout,
          Future.sync(() => _wasAccountDeleted(id)),
        );
      } catch (error, stack) {
        // Unavailable or late: keep this UUID's files, try the next one.
        inconclusive ??= error;
        inconclusiveStack ??= stack;
        continue;
      }
      // A late positive from an abandoned pass admits nothing; the next pass
      // reads the receipt again under its own budget.
      if (!_isCurrentPass(pass, deadline)) return;
      if (!deleted) continue;
      await _admitDeletedAccount(id);
    }
    if (inconclusive != null) {
      Error.throwWithStackTrace(inconclusive, inconclusiveStack!);
    }
  }

  /// Admits confirmed cleanup for [id] once; concurrent callers join it.
  Future<void> _admitDeletedAccount(String id) {
    final existing = _admittedCleanups[id];
    if (existing != null) return existing;
    final ticket = _runDeletedAccountCleanup(id);
    _admittedCleanups[id] = ticket;
    _cleanupPending.value = true;
    ticket.ignore(); // Observed by every waiter; never an unhandled error.
    ticket.whenComplete(() {
      if (identical(_admittedCleanups[id], ticket))
        _admittedCleanups.remove(id);
      if (!_disposed) _cleanupPending.value = _admittedCleanups.isNotEmpty;
    }).ignore();
    return ticket;
  }

  Future<void> _runDeletedAccountCleanup(String id) async {
    _observeCurrentSession();
    int? deletionGeneration;
    String? deletionToken;
    Session? deletionSession;
    // Receipt admission already succeeded. A proof callback may retire the
    // runtime; skip its bookkeeping then, but retain this UUID's cleanup.
    if (!_disposed && _client.auth.currentUser?.id == id) {
      deletionSession = _client.auth.currentSession;
      deletionToken = deletionSession?.accessToken;
      deletionGeneration = ++_verificationGeneration;
      _closeUnavailable();
    }
    await _onDeletedAccount(id);
    _observeCurrentSession();
    // Bound to the exact deleted Session, not to the verification generation
    // that opened this ticket: a later Retry joins the ticket instead of
    // starting a second erase, and the dead Session must still be discarded.
    // A replacement Session (even same UUID/token) is never signed out.
    if (deletionGeneration != null &&
        !_disposed &&
        _client.auth.currentUser?.id == id &&
        identical(_client.auth.currentSession, deletionSession) &&
        _client.auth.currentSession?.accessToken == deletionToken) {
      // The SDK drops the memory Session before remote logout; a stalled
      // logout must not keep this ticket (and its joiners) pending forever.
      final deadline = MotionDeadline(_guestTimeout);
      try {
        await deadline.race(_client.auth.signOut(scope: SignOutScope.local));
      } catch (_) {
        // A deleted remote account cannot revoke an expired session.
      } finally {
        deadline.close();
      }
    }
  }

  Future<void> _verifyWithoutUnhandledError({bool explicit = true}) async {
    try {
      await (explicit ? refreshIdentity() : _verifyCurrentSession());
    } catch (_) {
      // The gate stays closed. The account page can trigger an explicit retry.
    }
  }

  bool _isCurrentVerification(
    int generation,
    String id,
    String? token,
    Session? session,
  ) =>
      !_disposed &&
      generation == _verificationGeneration &&
      _client.auth.currentUser?.id == id &&
      identical(_client.auth.currentSession, session) &&
      _client.auth.currentSession?.accessToken == token;

  /// The SDK can put a new Session object in place without an event. Nothing
  /// else would notice it, so the start looks for it a limited number of times.
  void _watchForReplacement(Duration total) {
    const step = Duration(milliseconds: 250);
    // Counted, not timed: a paused app must not use up the watch.
    var left = total.inMilliseconds ~/ step.inMilliseconds;
    _replacementWatch = Timer.periodic(step, (timer) {
      if (_disposed || left-- <= 0) {
        timer.cancel();
        return;
      }
      _checkReplacedSession();
    });
  }

  /// Checks the current Session when it replaced the checked one unseen. A
  /// running check notices a replacement itself when its answer arrives.
  void _checkReplacedSession() {
    if (_disposed || _runningGeneration == _verificationGeneration) return;
    if (_phase.value == MotionIdentityPhase.signedOut) return;
    if (_checkedSession == null) return; // The first check is still to come.
    _recheckIfReplaced(_verificationGeneration);
  }

  /// A replaced Session inherits no proof: it gets a check with its own token.
  /// Only the newest check may continue this way, never one that a sign-out,
  /// a guest choice or a later check has overtaken.
  void _recheckIfReplaced(int generation) {
    if (_disposed || generation != _verificationGeneration) return;
    final current = _client.auth.currentSession;
    if (current == null || identical(current, _checkedSession)) return;
    if (_recheckCount >= _maxRechecks) {
      // Replaced again and again: end closed, with retry and guest on screen.
      _checkedSession = current;
      _closeUnavailable(refused: false);
      return;
    }
    if (_recheckTimer?.isActive ?? false) return;
    _recheckTimer = Timer(_recheckPause, () {
      // Signed out, a guest choice or overtaken since: nothing to check.
      if (_disposed || generation != _verificationGeneration) return;
      _recheckCount++;
      unawaited(_verifyWithoutUnhandledError(explicit: false));
    });
  }

  /// Refreshes Auth proof for the captured current Session.
  ///
  /// Completion can also mean this request was superseded. Hosts query
  /// isCurrentSessionVerified and recheck their captured Session/storage ticket.
  /// An unchanged, already verified Session keeps its previous proof pending
  /// refresh; a latest matching refusal invalidates it. Without an answer the
  /// call fails, but the person confirmed before stays accepted: the runtime
  /// asks again by itself, and a refusal then closes the account at once.
  ///
  /// When the Session was replaced during the check, its answer is dropped and
  /// the current Session is checked by itself, with a limit on repeats. This
  /// call does not wait for that check.
  Future<void> refreshIdentity() {
    _recheckCount = 0;
    return _verifyCurrentSession();
  }

  Future<void> _verifyCurrentSession() async {
    if (_disposed) return;
    _observeCurrentSession();
    if (_disposed) return;
    final claimedSession = _client.auth.currentSession;
    final claimedId = claimedSession?.user.id;
    final claimedToken = claimedSession?.accessToken;
    final generation = ++_verificationGeneration;
    _checkedSession = claimedSession;
    _recheckTimer?.cancel();
    _outageTimer?.cancel();
    _outageTimer = null;
    if (claimedSession == null || claimedId == null) {
      _clearIdentityProof();
      _userId.value = null;
      _phase.value = MotionIdentityPhase.signedOut;
      _notifyIdentityVerification();
      return;
    }
    if (_userId.value != claimedId) {
      _userId.value = null;
      _phase.value = MotionIdentityPhase.verifying;
    }

    if (_disposed) return;
    _runningGeneration = generation;
    // One total budget for getUser and any cleanup/logout it admits.
    final deadline = MotionDeadline(_identityTotalTimeout);
    bool isCurrent() => _isCurrentVerification(
      generation,
      claimedId,
      claimedToken,
      claimedSession,
    );
    final confirmations = _confirmations;
    void overtakenRefusal() =>
        _refuseOvertaken(claimedId, claimedSession, confirmations);
    final answer = _client.auth.getUser(claimedToken);
    try {
      final verified = await deadline.raceWithin(
        _identityVerificationTimeout,
        answer,
      );
      // Observe the actual Session, not the stale request's Session. A newer
      // accepted proof for the actual Session must survive this completion.
      _observeCurrentSession();
      if (!isCurrent()) {
        if (verified.user?.id != claimedId) overtakenRefusal();
        _recheckIfReplaced(generation);
        return;
      }
      if (verified.user?.id != claimedId) {
        throw StateError('Motion account identity mismatch');
      }
      // Only a latest matching Auth success may capture accepted credentials.
      _recheckCount = 0;
      _confirmations++;
      _lastConfirmation?.confirmed(claimedId);
      _accept(claimedSession);
    } catch (error) {
      _observeCurrentSession();
      if (!isCurrent()) {
        if (error is TimeoutException) {
          _followLateAnswer(
            answer,
            claimedSession,
            isCurrent,
            overtakenRefusal,
          );
        } else if (!_isNoAnswer(error, claimedSession)) {
          overtakenRefusal();
        }
        // The SDK swapped the Session meanwhile and nobody answered: the known
        // person does not wait a second time. The new Session is still checked.
        if (generation == _verificationGeneration &&
            _staysOpen(error, claimedSession) &&
            !isCurrentSessionVerified) {
          _accept(_client.auth.currentSession!);
        }
        _recheckIfReplaced(generation);
        if (error is AuthException) return;
        rethrow;
      }
      if (_staysOpen(error, claimedSession)) {
        _recheckAfterOutage();
        if (!isCurrentSessionVerified) _accept(claimedSession);
        if (error is TimeoutException) {
          _followLateAnswer(
            answer,
            claimedSession,
            isCurrent,
            overtakenRefusal,
          );
        }
        rethrow;
      }
      _closeUnavailable(refused: !_isNoAnswer(error, claimedSession));
      if (error is TimeoutException && _lastConfirmation != null) {
        _forgetAfterLateRefusal(answer, claimedSession, confirmations);
      }
      if (error is AuthException && error.code == 'user_not_found') {
        // Explicit matching user_not_found admits this UUID's cleanup. When the
        // budget ends first the cleanup keeps running; this call reports it as
        // pending (not success) and the gate stays closed.
        try {
          await deadline.race(_admitDeletedAccount(claimedId));
        } on TimeoutException {
          throw const MotionLocalCleanupPending();
        }
        return;
      }
      rethrow;
    } finally {
      if (_runningGeneration == generation) _runningGeneration = null;
      deadline.close();
    }
  }

  /// The wait is over, the request is not: a refusal still closes the account
  /// when it arrives. A late success adds nothing, the person is open already.
  void _followLateAnswer(
    Future<UserResponse> answer,
    Session asked,
    bool Function() isCurrent,
    void Function() overtakenRefusal,
  ) {
    final id = asked.user.id;
    answer
        .then<void>(
          (late) {
            if (late.user?.id == id) return;
            isCurrent() ? _closeUnavailable() : overtakenRefusal();
          },
          onError: (Object error) async {
            if (_isNoAnswer(error, asked)) return;
            if (!isCurrent()) return overtakenRefusal();
            _closeUnavailable();
            if (error is AuthException && error.code == 'user_not_found') {
              await _admitDeletedAccount(id);
            }
          },
        )
        .ignore();
  }

  /// The wait ended closed, because nobody was known. A refusal that arrives
  /// after it still ends the offline start, unless a confirmation came first.
  void _forgetAfterLateRefusal(
    Future<UserResponse> answer,
    Session asked,
    int confirmations,
  ) {
    void forget() {
      if (confirmations == _confirmations) _lastConfirmation?.forget();
    }

    answer
        .then<void>(
          (late) {
            if (late.user?.id != asked.user.id) forget();
          },
          onError: (Object error) {
            if (!_isNoAnswer(error, asked)) forget();
          },
        )
        .ignore();
  }

  /// The server refused [session], but a newer check has begun since. That
  /// check may get no answer, so the refusal must not be lost: it ends what
  /// was known about the person, unless the server confirmed them meanwhile.
  /// It never admits a cleanup.
  void _refuseOvertaken(String id, Session session, int confirmations) {
    if (_disposed || confirmations != _confirmations) return;
    if (_knownUserId != id) {
      // Nobody is known in this run, but the device may still hold a record.
      if (_knownUserId == null) _lastConfirmation?.forget();
      return;
    }
    // A renewed Session may still be good. While its own check is on the way,
    // that answer decides; without one it closes, nobody is known any more.
    if (!identical(_client.auth.currentSession, session) &&
        _runningGeneration == _verificationGeneration) {
      _knownUserId = null;
      _lastConfirmation?.forget();
      return;
    }
    _closeUnavailable();
  }

  static Future<MotionAccountRuntime> initialize({
    required String url,
    required String publishableKey,
    required MotionApp app,
    required String emailRedirectTo,
    required Future<void> Function(String userId) onDeletedAccount,
    required Future<Iterable<String>> Function() localAccountIds,
    MotionMembershipCache? membershipCache,

    /// Where Supabase persists the session. Null (default) keeps Supabase's
    /// own storage, unchanged for every existing app. A host that wants the
    /// session elsewhere (for example the iOS Keychain) passes its own
    /// [LocalStorage]; see [MotionMigratingSessionStorage] for the one-time,
    /// loss-free move from the old store.
    LocalStorage? sessionStorage,

    /// Where the host keeps who was confirmed last. With it, a start without a
    /// network opens the stored session of that person for
    /// [motionOfflineStartLimit] after the last confirmation. Null (default):
    /// such a start stays closed, as before.
    MotionLastConfirmationStore? lastConfirmationStore,
  }) async {
    final server = Uri.tryParse(url);
    final redirect = Uri.tryParse(emailRedirectTo);
    final localServer =
        server != null &&
        (server.host == 'localhost' || server.host == '127.0.0.1');
    if (server == null ||
        server.host.isEmpty ||
        (server.scheme != 'https' &&
            !(localServer && !kReleaseMode && server.scheme == 'http')) ||
        publishableKey.isEmpty ||
        redirect == null ||
        redirect.scheme != 'com.yulalab.${app.name}' ||
        redirect.host != 'auth' ||
        redirect.path != '/callback') {
      throw ArgumentError('Invalid Motion account configuration');
    }

    final ordered = sessionStorage == null
        ? null
        : MotionOrderedSessionStorage(sessionStorage);
    final supabase = await Supabase.initialize(
      url: url,
      publishableKey: publishableKey,
      authOptions: motionAuthOptions(
        redirect: redirect,
        sessionStorage: ordered,
      ),
    );
    final client = supabase.client;
    ordered?.follow(client.auth);
    // This client never receives the user's session, so a receipt remains
    // readable after Auth has already discarded an expired cached session.
    final receiptClient = SupabaseClient(
      url,
      publishableKey,
      authOptions: const AuthClientOptions(autoRefreshToken: false),
    );
    const receiptReadTimeout = Duration(seconds: 10);
    Future<bool> wasAccountDeleted(String userId) async {
      // Abort releases the anonymous read; callers also race their own budget.
      final deadline = MotionDeadline(receiptReadTimeout);
      try {
        final result = await deadline.race(
          receiptClient
              .rpc('motion_was_account_deleted', params: {'p_user_id': userId})
              .abortSignal(deadline.signal),
        );
        if (result is! bool) throw StateError('Invalid deletion receipt');
        return result;
      } finally {
        deadline.close();
      }
    }

    final lastConfirmation = lastConfirmationStore == null
        ? null
        : LastConfirmationKeeper(lastConfirmationStore);
    final confirmedUserId = client.auth.currentUser == null
        ? null
        : await lastConfirmation?.recentUserId();
    return MotionAccountRuntime._(
      MotionAccountClient(
        supabase: client,
        app: app,
        emailRedirectTo: emailRedirectTo,
        deletionReceipt: wasAccountDeleted,
        membershipCache: membershipCache,
      ),
      client,
      onDeletedAccount,
      localAccountIds,
      wasAccountDeleted,
      receiptClient,
      const Duration(minutes: 2),
      const Duration(seconds: 10),
      const Duration(seconds: 20),
      receiptReadTimeout,
      const Duration(seconds: 20),
      const Duration(seconds: 20),
      const Duration(seconds: 30),
      // The SDK's second restore is not awaited and reads the host's store,
      // which can be slow (Keychain, Keystore).
      const Duration(minutes: 1),
      lastConfirmation,
      confirmedUserId,
    );
  }

  void dispose() {
    if (_disposed) return;
    _disposed = true;
    _clearIdentityProof();
    // Fence before callbacks. close() defers notifier disposal until every
    // owned pulse has unwound, including a listener's reentrant dispose().
    _identityVerification.pulse();
    _identityVerification.close();
    _receiptRetry?.cancel();
    _replacementWatch?.cancel();
    _recheckTimer?.cancel();
    _outageTimer?.cancel();
    WidgetsBinding.instance.removeObserver(this);
    _subscription.cancel();
    _receiptClient?.dispose();
    _userId.close();
    _phase.close();
    _passwordRecovery.close();
    _callbackFailure.close();
    _cleanupPending.close();
  }
}
