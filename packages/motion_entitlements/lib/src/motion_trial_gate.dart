import 'package:supabase_flutter/supabase_flutter.dart';

/// The shared Motion+ free trial: on offer or not, and at most once per Motion
/// account. The server decides both.
///
/// Each app's Motion+ is a separate store subscription group / package, so
/// the stores alone would offer the trial again in every app. The purchase
/// adapter asks this gate before showing or buying a Motion+ trial.
abstract interface class MotionTrialGate {
  /// Whether this account may start a Motion+ free trial now.
  /// Unknown (no session, network error) answers false: no trial is claimed.
  Future<bool> motionPlusTrialAvailable();

  /// App Store only: a server-signed JWS with `allowIntroductoryOffer=false`
  /// for [productId] when no trial is available, for StoreKit 2's
  /// introductory-offer-eligibility purchase option. Null when no denial is
  /// needed or it cannot be produced (for example iOS 15 without an app
  /// transaction ID); Apple's own eligibility then applies.
  Future<String?> appleIntroductoryOfferDenial(String productId);
}

/// Asks `motion-check-membership` whether a trial is available, and
/// `motion-offer-eligibility` for the App Store denial. Whether the shared
/// trial is on offer at all is the server's setting (O2-051).
class SupabaseMotionTrialGate implements MotionTrialGate {
  const SupabaseMotionTrialGate({
    required this.supabase,
    required this.appId,
    required this.appTransactionId,
    this.timeout = const Duration(seconds: 10),
  });

  final SupabaseClient supabase;
  final String appId;

  /// The App Store app transaction ID (native; null where unavailable).
  final Future<String?> Function() appTransactionId;

  /// The membership page waits for these answers; later than this is no trial,
  /// or no denial.
  final Duration timeout;

  @override
  Future<bool> motionPlusTrialAvailable() async {
    final userId = supabase.auth.currentUser?.id;
    final token = supabase.auth.currentSession?.accessToken;
    if (userId == null || token == null || token.isEmpty) return false;
    try {
      final response = await supabase.functions
          .invoke(
            'motion-check-membership',
            headers: {'Authorization': 'Bearer $token'},
            body: {'appId': appId},
          )
          .timeout(timeout);
      final data = response.data;
      return response.status == 200 &&
          data is Map &&
          data['motionPlusTrialAvailable'] == true &&
          supabase.auth.currentUser?.id == userId;
    } on Object {
      return false;
    }
  }

  @override
  Future<String?> appleIntroductoryOfferDenial(String productId) async {
    final token = supabase.auth.currentSession?.accessToken;
    if (token == null || token.isEmpty) return null;
    try {
      final transactionId = await appTransactionId();
      if (transactionId == null) return null;
      final response = await supabase.functions
          .invoke(
            'motion-offer-eligibility',
            headers: {'Authorization': 'Bearer $token'},
            body: {
              'appId': appId,
              'productId': productId,
              'appTransactionId': transactionId,
            },
          )
          .timeout(timeout);
      final data = response.data;
      if (response.status != 200 || data is! Map) return null;
      final jws = data['introductoryOfferEligibilityJws'];
      return data['trialAvailable'] == false && jws is String && jws.isNotEmpty
          ? jws
          : null;
    } on Object {
      return null;
    }
  }
}
