# Changelog

## Unreleased (O2-051)

- `SupabaseMotionTrialGate.motionPlusTrialAvailable()` asks `motion-check-membership` instead of reading `motion_trial_ledger`: whether the shared Motion+ trial is on offer is the server's decision (`MOTION_PLUS_TRIAL_OFFER`, off). No answer within `timeout` (10 seconds) or an unknown one means "no trial".
- Compatibility: additive (`timeout` is optional), no signature changed. A consumer test that fakes the ledger request has to fake the function call instead.

## Unreleased (O2-052)

- Additive: `StorePurchaseEvidence.restoreRequested` (and `withRestoreRequested`), `PurchaseCoordinator.verifyAndComplete(update, restoreRequested: ...)` and `MotionPurchaseRestoreRequired` (a `FunctionsHttpException` with status 409).
- An app that sets the mark must send it with every purchase event: `true` only after the person pressed "Restore purchases". With `false` the server never moves the subscription of a deleted account; the event stays unfinished and can be restored with the button.
- Compatibility for pinned consumers: without the mark nothing is sent and every answer stays as it was. No new dependency; the package version is not bumped (0.4.0).

## Unreleased (O2-017)

- Dependencies: `supabase_flutter` is pinned exactly to 2.18.5 (was 2.18.4), together with `motion_account`. A consumer that moves its pin to this revision must let its own `supabase_flutter` line resolve to 2.18.5 (an exact pin must be moved to it), or version resolution fails. Consumers on an older pin are not affected.

## Unreleased (OST-189)

- Additive: new `MotionPurchaseAccountConflict` (exported from `motion_entitlements.dart`), a `FunctionsHttpException` subclass with status 409.
- `SupabasePurchaseServerAdapter` throws it only when `motion-verify-purchase` answers 409 with `{"error": "purchase_account_conflict"}` and the same user/session/token that started the purchase is still current; otherwise the original `FunctionsHttpException` is rethrown unchanged. Nothing is granted or cached.
- Compatibility for pinned consumers: `MotionPurchaseAccountConflict` extends `FunctionsHttpException` (itself a `FunctionException`; see `functions_client` 2.7.2 `lib/src/types.dart`), so both `on FunctionException` and `on FunctionsHttpException` handlers still catch it exactly as before. Consumers that want the "subscription belongs to another account" message catch `MotionPurchaseAccountConflict` first.
- No other signature changed, no new dependency; the package version is not bumped (0.4.0).
