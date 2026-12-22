import 'package:supabase_flutter/supabase_flutter.dart';

/// The server refused a purchase because the subscription is already bound to
/// another (non-deleted) account. Nothing is granted or cached.
///
/// Extends [FunctionsHttpException] (itself a [FunctionException]), so both
/// existing `on FunctionException` and `on FunctionsHttpException` handlers
/// keep catching it exactly as before; callers that want to tell the user
/// "this subscription belongs to another account" catch this type first.
class MotionPurchaseAccountConflict extends FunctionsHttpException {
  const MotionPurchaseAccountConflict({super.details, super.reasonPhrase})
    : super(status: 409);
}

/// The subscription belonged to an account that has been deleted. It moves to
/// this account only after the person presses "Restore purchases"; this event
/// came from the store by itself. Nothing is granted, cached or finished, so
/// the purchase can still be restored. The server gives this answer only to a
/// request that says whether a restore was asked for.
class MotionPurchaseRestoreRequired extends FunctionsHttpException {
  const MotionPurchaseRestoreRequired({super.details, super.reasonPhrase})
    : super(status: 409);
}

/// A new purchase needs a stated age first (O2-046). Nothing is granted,
/// cached or finished. This package does not try again by itself: the app keeps
/// the event and sends it again after the age is stated (or the person presses
/// "Restore purchases"). The server gives this answer only to a request with
/// `restoreRequested: false`.
class MotionPurchaseAgeRequired extends FunctionsHttpException {
  const MotionPurchaseAgeRequired({super.details, super.reasonPhrase})
    : super(status: 409);
}
