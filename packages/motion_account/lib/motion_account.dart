library;

export 'src/auth_callback_failure.dart';
export 'src/motion_account_client.dart';
export 'src/motion_account_page.dart';
export 'src/motion_membership_page.dart';
export 'src/motion_account_runtime.dart'
    hide
        motionCheckReplacedSession,
        motionReplacedWithoutEvent,
        motionStaysOpen;
export 'src/motion_last_confirmation.dart'
    hide LastConfirmationKeeper, motionConfirmationKeepers;
export 'src/motion_session_restore_order.dart' show MotionSignOutNote;
export 'src/motion_session_storage.dart';
export 'src/motion_identity_gate.dart';
export 'src/motion_paid_access.dart';
export 'src/motion_release_policy.dart';
export 'src/motion_account_localizations.dart';
export 'src/motion_age_policy.dart';
export 'src/motion_device_consent.dart';

export 'package:motion_platform_signals/motion_platform_signals.dart'
    show MotionStoreAgeSignal;
