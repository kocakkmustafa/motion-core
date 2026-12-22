import 'package:supabase_flutter/supabase_flutter.dart';

/// May this account start a NEW purchase now? "Restore purchases" and a right
/// that exists are never asked.
enum NewPurchasePermission {
  allowed,

  /// The account has not stated an age yet.
  ageRequired,

  /// No answer (no session, network, server). Do not start a purchase; offer
  /// to try again.
  unknown,
}

/// Asked before the store's payment sheet opens. Whether there is a rule at
/// all is the server's setting; without one every signed-in account is allowed.
abstract interface class NewPurchaseCheck {
  Future<NewPurchasePermission> newPurchasePermission();
}

/// Asks `motion-check-membership`.
class SupabaseNewPurchaseCheck implements NewPurchaseCheck {
  const SupabaseNewPurchaseCheck({
    required this.supabase,
    required this.appId,
    this.timeout = const Duration(seconds: 10),
  });

  final SupabaseClient supabase;
  final String appId;

  /// The person waits for this answer; later than this it is unknown.
  final Duration timeout;

  @override
  Future<NewPurchasePermission> newPurchasePermission() async {
    final userId = supabase.auth.currentUser?.id;
    final token = supabase.auth.currentSession?.accessToken;
    if (userId == null || token == null || token.isEmpty) {
      return NewPurchasePermission.unknown;
    }
    try {
      final response = await supabase.functions
          .invoke(
            'motion-check-membership',
            headers: {'Authorization': 'Bearer $token'},
            body: {'appId': appId, 'newPurchase': true},
          )
          .timeout(timeout);
      final data = response.data;
      if (response.status != 200 ||
          data is! Map ||
          supabase.auth.currentUser?.id != userId) {
        return NewPurchasePermission.unknown;
      }
      // A server that does not know the question has no rule.
      if (!data.containsKey('newPurchase')) {
        return NewPurchasePermission.allowed;
      }
      return switch (data['newPurchase']) {
        'allowed' => NewPurchasePermission.allowed,
        'age_required' => NewPurchasePermission.ageRequired,
        _ => NewPurchasePermission.unknown,
      };
    } on Object {
      return NewPurchasePermission.unknown;
    }
  }
}
