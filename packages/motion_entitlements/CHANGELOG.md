# Changelog

## Unreleased (O2-017)

- Dependencies: `supabase_flutter` is pinned exactly to 2.18.5 (was 2.18.4), together with `motion_account`. A consumer that moves its pin to this revision must let its own `supabase_flutter` line resolve to 2.18.5 (an exact pin must be moved to it), or version resolution fails. Consumers on an older pin are not affected.

## Unreleased (OST-189)

- Additive: new `MotionPurchaseAccountConflict` (exported from `motion_entitlements.dart`), a `FunctionsHttpException` subclass with status 409.
- `SupabasePurchaseServerAdapter` throws it only when `motion-verify-purchase` answers 409 with `{"error": "purchase_account_conflict"}` and the same user/session/token that started the purchase is still current; otherwise the original `FunctionsHttpException` is rethrown unchanged. Nothing is granted or cached.
- Compatibility for pinned consumers: `MotionPurchaseAccountConflict` extends `FunctionsHttpException` (itself a `FunctionException`; see `functions_client` 2.7.2 `lib/src/types.dart`), so both `on FunctionException` and `on FunctionsHttpException` handlers still catch it exactly as before. Consumers that want the "subscription belongs to another account" message catch `MotionPurchaseAccountConflict` first.
- No other signature changed, no new dependency; the package version is not bumped (0.4.0).
