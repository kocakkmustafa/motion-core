# What the server functions write into their logs

Read 2026-12-24 (O2-116, release condition B20): all nine functions and every shared file, at core main `b18123b`. The list of statements is `tools/health_alarm/function_logs.v1.json`; `tools/health_alarm/test_function_logs.py` is red when a line is added or changed, until somebody has read it.

**Result: no statement writes an account id, name, e-mail address, token, purchase reference, network address or text a person wrote.** Every line is an event name and, for some, fields from this table.

| Function | Events | Fields beside the event | What the fields can hold |
|---|---|---|---|
| `motion-check-membership` | `motion_auth_lookup_unavailable` | `endpoint`, `status`, `threw` | fixed word; number of the sign-in service's answer or nothing; yes or no |
| the same, through shared files | `motion_app_day_not_stored`, `motion_membership_unknown_provider_response`, `motion_membership_rows_truncated`, `motion_min_version_config_invalid` | `store`, `rows`, `appId` | `apple` or `google`; a number of rows; name of one of our apps |
| every function with a call limit | `motion_rate_limit_unavailable` | `endpoint` | fixed word |
| `motion-verify-purchase` | none of its own; the shared store check as above | | |
| `motion-offer-eligibility`, `motion-delete-account`, `motion-store-notifications` | none of their own | | |
| `motion-ostinato-progress` | `motion_auth_lookup_unavailable`, `motion_ostinato_progress_unavailable` | `step`, `code` | fixed word of the step; error code of the database |
| `motion-parental-consent` | `motion_consent_mail_failed`, `motion_consent_key_config`, `motion_consent_forget_failed`, `motion_consent_unclaim_failed`, `motion_consent_trace_failed`, `motion_consent_reopen_failed` | `failure`, `stage`, `code`, `issue` | fixed words; the mail server's three-digit answer, never its text; name of the setting that is missing or wrong, never its value |
| `motion-observe` | `motion_observation_recipient_invalid`, `motion_observation_failed`, `motion_observation_delivery_failed` | `code` | error code of the database or a fixed word |
| `motion-health-alarm` | `motion_health_alarm_setup`, `motion_health_alarm_mail_failed` | `issue`, `failure`, `stage`, `code` | as for the parent mail |

**Errors nobody catches** are written by the platform with their message. Our own `throw` lines carry fixed texts, names of settings and codes. A failed request to Google can name its address, and that address holds the purchase token; both callers catch it and log nothing (`motion-verify-purchase/index.ts`, `_shared/motion_entitlement_refresh.ts`).

**Database.** The migrations write no `raise log`, `notice`, `info` or `warning`. The values inside `raise exception` are names of steps, settings and states.

**The approval link** for a parent carries its token behind `#`; a browser does not send that part to a server.

## Not covered here
- The provider keeps logs of its own about each request (such as network address, time and path). We do not write them; how long they are kept is the provider's rule.
- Nothing was read in a live or trial project. That needs one run on the trial project and a look at its logs (`docs/93-DENEME-PROJESI-KURULUMU.md`).
