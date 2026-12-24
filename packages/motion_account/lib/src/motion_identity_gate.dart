import 'dart:async';

import 'package:flutter/material.dart';
import 'package:supabase_flutter/supabase_flutter.dart';

import 'auth_callback_error.dart';
import 'motion_account_runtime.dart';
import 'motion_account_localizations.dart';

/// Closes new admission until the exact current Auth Session is verified.
///
/// The host key identifies its existing owner/resource ticket and stays stable
/// on ordinary same-owner credential refresh. Already admitted State is hidden,
/// not rebound, while replacement credentials are awaiting proof. Host actions
/// still check their captured Session and ticket before and after every await.
class MotionIdentityGate extends StatelessWidget {
  const MotionIdentityGate({
    super.key,
    required this.runtime,
    required this.child,
    this.theme,
    this.darkTheme,
    this.themeMode,
    this.locale,
    this.preferredLocales,
  });

  final MotionAccountRuntime runtime;
  final Widget child;

  /// Presentation of the loading/recovery surface. With no explicit theme,
  /// inherit the effective parent Theme without rebinding identity or child.
  final ThemeData? theme;
  final ThemeData? darkTheme;
  final ThemeMode? themeMode;
  final Locale? locale;
  final List<Locale>? preferredLocales;

  @override
  Widget build(BuildContext context) => _MotionIdentityGateBody(
    runtime: runtime,
    theme: theme,
    darkTheme: darkTheme,
    themeMode: themeMode,
    locale: locale,
    preferredLocales: preferredLocales,
    child: child,
  );
}

class _MotionIdentityGateBody extends StatefulWidget {
  const _MotionIdentityGateBody({
    required this.runtime,
    required this.child,
    this.theme,
    this.darkTheme,
    this.themeMode,
    this.locale,
    this.preferredLocales,
  });

  final MotionAccountRuntime runtime;
  final Widget child;
  final ThemeData? theme;
  final ThemeData? darkTheme;
  final ThemeMode? themeMode;
  final Locale? locale;
  final List<Locale>? preferredLocales;

  @override
  State<_MotionIdentityGateBody> createState() =>
      _MotionIdentityGateBodyState();
}

class _MotionIdentityGateBodyState extends State<_MotionIdentityGateBody> {
  late MotionAccountRuntime _boundRuntime;
  Listenable? _changes;
  VoidCallback? _listener;
  StreamSubscription<AuthState>? _auth;
  // Event classification is independent of proof completion. A fast getUser
  // must not erase the evidence of a distinct fresh signedIn awaiting delivery.
  Session? _handledSession;

  /// A replacement this gate has seen but no event or proof has classified.
  Session? _unclassifiedSession;
  Widget? _retainedChild;
  Key? _slotKey;
  Key? _configurationTicketKey;
  String? _scopeOwner;
  bool _recovery = false;
  bool _authUnavailable = false;
  Object? _guestRecovery;
  bool _closed = false;
  Object? _retirementFrame;
  // A check has its own budget (10 s). This one is for the screen: whatever
  // keeps a check from ending, the person gets a way out after it.
  static const _checkingLimit = Duration(seconds: 15);
  Timer? _checkingTimer;
  bool _checkingTooLong = false;

  @override
  void initState() {
    super.initState();
    _bind(widget.runtime);
  }

  @override
  void didUpdateWidget(covariant _MotionIdentityGateBody oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (!identical(oldWidget.runtime, widget.runtime)) {
      _unbind();
      _retireScope();
      _bind(widget.runtime);
    }
    _synchronize();
  }

  bool _isBound(MotionAccountRuntime runtime) =>
      !_closed &&
      mounted &&
      identical(runtime, _boundRuntime) &&
      identical(runtime, widget.runtime);

  void _bind(MotionAccountRuntime runtime) {
    _boundRuntime = runtime;
    _handledSession = runtime.account.supabase.auth.currentSession;
    _configurationTicketKey = widget.child.key;
    _recovery = runtime.isPasswordRecovery;
    _authUnavailable = false;
    // Disposed phase/ValueNotifiers still have readable snapshots. They must
    // never be used for guest admission or receive new listener registrations.
    if (runtime.isDisposed) return;
    _listener = () {
      if (!_isBound(runtime)) return;
      if (runtime.isCurrentSessionVerified) _authUnavailable = false;
      _changed(runtime); // Includes the final pulse after isDisposed is true.
    };
    _changes = Listenable.merge([
      runtime.phase,
      runtime.identityVerification,
      runtime.passwordRecovery,
    ])..addListener(_listener!);
    _auth = runtime.account.supabase.auth.onAuthStateChange.listen(
      (state) => _handleAuth(runtime, state),
      onError: (Object error, StackTrace __) {
        if (!_isBound(runtime) || runtime.isDisposed) return;
        // A passing network error keeps the confirmed person's screen.
        if (motionStaysOpen(runtime, error)) return;
        _guestRecovery = null; // A newer error supersedes any pending recovery.
        // OST-059: a deep-link callback failure says nothing about the open
        // session; the runtime re-verifies it with the server (phase verifying),
        // so the gate must not show the "unverified" blocker meanwhile. If that
        // check fails, the runtime's own phase (unavailable) closes the gate.
        if (!(runtime.account.supabase.auth.currentUser != null &&
            isCallbackAuthError(error))) {
          _authUnavailable = true;
        }
        _changed(runtime);
      },
    );
  }

  void _unbind() {
    _guestRecovery = null;
    _unclassifiedSession = null;
    _limitChecking(false); // A new runtime gets its own full limit.
    final listener = _listener;
    if (listener != null) _changes?.removeListener(listener);
    _changes = null;
    _listener = null;
    final subscription = _auth;
    _auth = null;
    if (subscription != null) {
      // State.dispose cannot await. This owned cancellation always has an error
      // handler; captured-runtime/closed guards fence any queued public event.
      unawaited(_cancelAuth(subscription));
    }
  }

  Future<void> _cancelAuth(StreamSubscription<AuthState> subscription) async {
    try {
      await subscription.cancel();
    } catch (_) {
      // A retired gate must never send work into its successor or an error zone.
    }
  }

  void _handleAuth(MotionAccountRuntime runtime, AuthState state) {
    if (!_isBound(runtime) || runtime.isDisposed) return;
    final actual = runtime.account.supabase.auth.currentSession;
    if (identical(state.session, _unclassifiedSession)) {
      _unclassifiedSession = null; // It had an event after all, only late.
    }
    if (!identical(state.session, actual)) {
      _changed(
        runtime,
      ); // Recompute live owner, never assign a stale event owner.
      return;
    }
    final distinct = !identical(actual, _handledSession);
    if (state.event == AuthChangeEvent.signedOut) {
      if (actual == null || !runtime.isCurrentSessionVerified) _retireScope();
      _handledSession = actual;
    } else if (state.event == AuthChangeEvent.tokenRefreshed) {
      // Public recoverSession can use this label for a different UUID. Equality
      // of the actual owner and the still-current host key are both required.
      // A refresh that follows an eventless replacement does not vouch for it.
      if (_unclassifiedSession != null ||
          (_retainedChild != null && actual?.user.id != _scopeOwner)) {
        _retireScope();
      }
      _unclassifiedSession = null;
      _handledSession = actual;
    } else if (state.event == AuthChangeEvent.signedIn ||
        state.event == AuthChangeEvent.initialSession ||
        state.event == AuthChangeEvent.passwordRecovery ||
        state.event == AuthChangeEvent.userUpdated) {
      if (distinct) _retireScope();
      _handledSession = actual;
    }
    _changed(runtime);
  }

  void _changed(MotionAccountRuntime runtime) {
    if (!_isBound(runtime)) return;
    _synchronize();
    setState(() {});
  }

  void _retireScope() {
    if (_retainedChild == null) return;
    _retainedChild = null;
    _slotKey = null;
    _scopeOwner = null;
    // First remove the old Element. A same-frame cold admission must not reuse
    // a descendant GlobalKey from a retired runtime/owner/ticket.
    final frame = Object();
    _retirementFrame = frame;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (_closed || !mounted || !identical(_retirementFrame, frame)) return;
      _retirementFrame = null;
      setState(() {});
    });
  }

  void _synchronize() {
    final runtime = _boundRuntime;
    if (runtime.isDisposed) {
      _retireScope();
      return;
    }
    final actual = runtime.account.supabase.auth.currentSession;
    if (widget.child.key != _configurationTicketKey) {
      _retireScope();
      _configurationTicketKey = widget.child.key;
      // The host supplied a new ticket: cold admission may classify the actual
      // Session at this new boundary, but still requires this runtime's proof.
      _handledSession = actual;
    }
    if (_retainedChild != null && actual?.user.id != _scopeOwner) {
      _retireScope();
    }
    if (_recovery != runtime.isPasswordRecovery) {
      _retireScope();
      _recovery = runtime.isPasswordRecovery;
    }
    if (actual != null &&
        !identical(actual, _handledSession) &&
        actual.user.id == _handledSession?.user.id &&
        motionReplacedWithoutEvent(runtime)) {
      // No event will ever classify this Session. It has its own proof, so it
      // is admitted like a new one: a fresh scope, never the retained State.
      _retireScope();
      _handledSession = actual;
    }
    if (actual == null || identical(actual, _handledSession)) {
      _unclassifiedSession = null;
    } else {
      _unclassifiedSession ??= actual;
    }
    if (!_ready || _retirementFrame != null) return;
    if (_retainedChild == null) {
      _scopeOwner =
          actual?.user.id; // null is a separately admitted guest scope.
      _slotKey = UniqueKey();
    }
    // Never hand new account-private configuration to an unverified retained
    // Element. Hidden State keeps only its last admitted configuration.
    _retainedChild = widget.child;
  }

  bool get _ready {
    final runtime = _boundRuntime;
    if (runtime.isDisposed || _authUnavailable || _retirementFrame != null) {
      return false;
    }
    final actual = runtime.account.supabase.auth.currentSession;
    if (actual == null) {
      return runtime.phase.value == MotionIdentityPhase.signedOut &&
          !runtime.isPasswordRecovery;
    }
    return runtime.phase.value == MotionIdentityPhase.verified &&
        runtime.isCurrentSessionVerified &&
        identical(actual, _handledSession);
    // An eventless replacement is classified in _synchronize, after its proof.
  }

  @override
  Widget build(BuildContext context) {
    _synchronize();
    final ready = _ready && _retainedChild != null;
    _limitChecking(!ready && _checking);
    return Stack(
      alignment: Alignment
          .topLeft, // Also supports top-level runApp without Directionality.
      fit: StackFit.expand,
      children: [
        Offstage(
          offstage: !ready,
          child: ExcludeFocus(
            excluding: !ready,
            child: ExcludeSemantics(
              excluding: !ready,
              child: _retainedChild == null
                  ? const SizedBox.shrink()
                  : KeyedSubtree(key: _slotKey, child: _retainedChild!),
            ),
          ),
        ),
        if (!ready) _blocker(context),
      ],
    );
  }

  /// The account is being checked, as far as this screen knows.
  bool get _checking {
    final runtime = _boundRuntime;
    final phase = runtime.phase.value;
    return !runtime.isDisposed &&
        !_authUnavailable &&
        (phase == MotionIdentityPhase.verifying ||
            (phase == MotionIdentityPhase.verified &&
                !runtime.isCurrentSessionVerified));
  }

  void _limitChecking(bool checking) {
    if (!checking) {
      _checkingTimer?.cancel();
      _checkingTimer = null;
      _checkingTooLong = false;
      return;
    }
    _checkingTimer ??= Timer(_checkingLimit, () {
      if (_closed || !mounted) return;
      setState(() => _checkingTooLong = true);
    });
    // The Session may have been replaced unseen: then nobody checks it yet.
    final runtime = _boundRuntime;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (_isBound(runtime)) motionCheckReplacedSession(runtime);
    });
  }

  Widget _blocker(BuildContext parentContext) {
    final runtime = _boundRuntime;
    // A scope retired after its proof leaves one frame before the fresh one.
    final reopening =
        _retirementFrame != null &&
        !_authUnavailable &&
        runtime.isCurrentSessionVerified;
    final pending = (_checking && !_checkingTooLong) || reopening;
    return MaterialApp(
      theme: widget.theme ?? Theme.of(parentContext),
      darkTheme: widget.darkTheme,
      themeMode: widget.themeMode,
      locale: MotionAccountLocalizations.localeFor(
        widget.locale ??
            Localizations.maybeLocaleOf(parentContext) ??
            MotionAccountLocalizations.localeListResolutionCallback(
              widget.preferredLocales ??
                  WidgetsBinding.instance.platformDispatcher.locales,
              MotionAccountLocalizations.supportedLocales,
            ),
      ),
      supportedLocales: MotionAccountLocalizations.supportedLocales,
      localizationsDelegates: MotionAccountLocalizations.delegates,
      localeResolutionCallback:
          MotionAccountLocalizations.localeResolutionCallback,
      home: Builder(
        builder: (context) {
          final strings = MotionAccountLocalizations.of(context);
          return Scaffold(
            body: SafeArea(
              child: Center(
                child: Padding(
                  padding: const EdgeInsets.all(24),
                  child: Column(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      if (pending) ...[
                        const CircularProgressIndicator(),
                        const SizedBox(height: 16),
                        Text(strings.text(MotionAccountString.checkingAccount)),
                      ] else ...[
                        Text(
                          strings.text(
                            MotionAccountString.accountVerificationFailed,
                          ),
                          textAlign: TextAlign.center,
                        ),
                        if (!runtime.isDisposed) ...[
                          const SizedBox(height: 16),
                          FilledButton(
                            onPressed: () async {
                              if (!_isBound(runtime) || runtime.isDisposed)
                                return;
                              if (_checkingTooLong) {
                                setState(() => _limitChecking(false));
                              }
                              try {
                                await runtime.refreshIdentity();
                              } catch (_) {
                                // Keep admission closed while retry is unavailable.
                              }
                            },
                            child: Text(
                              strings.text(MotionAccountString.retry),
                            ),
                          ),
                          TextButton(
                            onPressed: () async {
                              if (!_isBound(runtime) || runtime.isDisposed)
                                return;
                              final recovery = Object();
                              _guestRecovery = recovery;
                              try {
                                await runtime.continueAsGuest();
                                // Only this explicit, successfully completed guest
                                // action can recover a stream failure. A null auth
                                // event alone is not successful sign-out proof.
                                if (!_isBound(runtime) ||
                                    runtime.isDisposed ||
                                    !identical(_guestRecovery, recovery) ||
                                    runtime
                                            .account
                                            .supabase
                                            .auth
                                            .currentSession !=
                                        null ||
                                    runtime.phase.value !=
                                        MotionIdentityPhase.signedOut ||
                                    runtime.isPasswordRecovery)
                                  return;
                                _guestRecovery = null;
                                _authUnavailable = false;
                                _changed(runtime);
                              } catch (_) {
                                // No network/logout result supplies deletion proof.
                              }
                            },
                            child: Text(
                              strings.text(MotionAccountString.continueAsGuest),
                            ),
                          ),
                        ],
                      ],
                    ],
                  ),
                ),
              ),
            ),
          );
        },
      ),
    );
  }

  @override
  void dispose() {
    _closed = true;
    _checkingTimer?.cancel();
    _retirementFrame = null;
    _unbind();
    _retainedChild = null;
    super.dispose();
  }
}
