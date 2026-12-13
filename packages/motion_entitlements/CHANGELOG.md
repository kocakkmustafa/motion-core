# Changelog

## Unreleased (OST-189)

- Additive: new `MotionPurchaseAccountConflict` (exported from `motion_entitlements.dart`), a `FunctionException` subclass with status 409.
- `SupabasePurchaseServerAdapter` throws it only when `motion-verify-purchase` answers 409 with `{"error": "purchase_account_conflict"}` and the same user/session/token that started the purchase is still current; otherwise the original `FunctionsHttpException` is rethrown unchanged. Nothing is granted or cached.
- Compatibility for pinned consumers: `on FunctionException` handlers still catch it. A handler written as `on FunctionsHttpException` no longer catches this 409 case (`MotionPurchaseAccountConflict` extends `FunctionException`, not `FunctionsHttpException`; see `functions_client` 2.7.2 `lib/src/types.dart`). Consumers that want the "subscription belongs to another account" message catch `MotionPurchaseAccountConflict` first.
- No other signature changed, no new dependency; the package version is not bumped (0.4.0).
