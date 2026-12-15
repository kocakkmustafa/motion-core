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
