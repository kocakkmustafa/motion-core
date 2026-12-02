import 'motion_account_client.dart';

// Core's own page and gate reach the membership cache through these. A client
// that only `implements` [MotionAccountClient] (a test double or a wrapper
// written before the cache existed) does not have the members; it has no cache
// either, so there is nothing to do and the plain read is the right one.

/// The membership right before money is asked for: the server's answer, not a
/// remembered one. Without a cache it is the plain [membershipStatus].
Future<MotionMembershipStatus> recheckMembership(
  MotionAccountClient account,
) async {
  try {
    return await account.refreshMembershipStatus();
  } on NoSuchMethodError {
    return account.membershipStatus();
  }
}

/// Makes the next membership read ask the server (after a verified purchase or
/// restore, and before the gate re-checks).
void dropMembershipCache(MotionAccountClient account) {
  try {
    account.invalidateMembershipCache();
  } on NoSuchMethodError {
    // No cache to drop.
  }
}
