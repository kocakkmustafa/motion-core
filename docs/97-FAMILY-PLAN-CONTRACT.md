# Family plan: server contract

Status: written 2027-01-02 (row OS-51) before the code, `supabase/functions/motion-family-plan` and `_shared/motion_family_*.ts`. Switched off: nothing here answers until `MOTION_FAMILY_PLAN` is `on`. No store product and no price exists yet.

One membership for up to four people: the person who bought it (the owner) and up to three others. Each has an account and progress of their own. Nobody sees anybody's progress, e-mail address or account id.

## The rules

1. A family plan is a store subscription to a family product, verified and stored like every other purchase (`motion-verify-purchase`, no new field). It gives its owner access like an individual plan.
2. A member has access because the owner's family purchase is verified now. Nothing is copied to the member. When the plan ends, is refunded or is changed to an individual plan, the members' access ends with the next membership check; when the owner renews, it returns and nobody needs a new invitation.
3. One plan per app. It opens the app it was bought for, not the other Motion apps. Today only `ostinato` has family products.
4. An invitation is a code that the owner hands on; the server sends no message. It works once, for 7 days, and takes one of the three places from the moment it is made.
5. A person holds at most one place per app. Inviting needs a family plan of one's own, never a place in somebody else's.
6. Age: inviting and joining need a stated age and an account that is not waiting for a parent's approval (under 13 is always refused here, with a parent's approval too; the age counts from the month after the birthday month, as everywhere on the server). A member whose account is restricted later, or whose stated age is corrected to under 13, has no access through the plan while that lasts; the place stays. Looking, removing and leaving are always possible.
7. A deleted account: a member's place becomes free; with the owner's account the whole group goes. "Restore purchases" on a new account brings the plan back (as for the individual plan), with empty places.

Product ids (names only, the products are made on the founder's word): App Store `com.yulalab.ostinato.family.monthly`, `.family.yearly`; Google Play `ostinato_family` with the base plans `monthly`, `yearly`.

## Request

`POST /functions/v1/motion-family-plan`, header `Authorization: Bearer <session token>`, JSON body of at most 1,024 bytes. Every answer carries `Cache-Control: no-store`.

| Field | |
|---|---|
| `action` | `status`, `invite`, `join`, `remove`, `leave` |
| `appId` | `ostinato` |
| `expectedUserId` | the account the app believes is signed in; it can only refuse |
| `label` | only `invite`, optional: the owner's own note who the place is for, 1 to 40 characters after trimming, no control characters. Only the owner gets it back |
| `code` | only `join`. Small letters, spaces and hyphens do not matter; `O` is read as `0`, `I` and `L` as `1` |
| `seatId` | only `remove` |

An unknown field is refused (`invalid_request`).

| Action | Who | Does |
|---|---|---|
| `status` | everybody | reads only |
| `invite` | owner with an active plan | takes a free place and gives the code **once**; the server keeps only its digest. Lost code: remove the invitation and make a new one |
| `join` | everybody else | takes the invited place |
| `remove` | owner, also after the plan ended | frees a place: takes an open invitation back or removes a member. A place that is already gone answers 200 too |
| `leave` | member | gives the place back. Not a member: 200 too |

## Answer, 200

Every action answers with the whole new state, so the app never has to work it out. One exception: `status` is `null` when `invite`, `join`, `remove` or `leave` is done but the state could not be read afterwards. The change holds; show the code of an `invite`, then ask for `status`:

```json
{
  "status": {
    "plan": {
      "active": true,
      "validUntil": "2027-02-01T10:00:00.000Z",
      "places": 3,
      "members": [
        { "seatId": "0b8c…", "state": "joined", "label": "Ada", "joinedAt": "2027-01-03T09:00:00.000Z", "inviteExpiresAt": null },
        { "seatId": "91fe…", "state": "invited", "label": null, "joinedAt": null, "inviteExpiresAt": "2027-01-10T09:00:00.000Z" }
      ]
    },
    "membership": null,
    "join": "allowed",
    "ownSubscription": false
  },
  "invite": { "seatId": "91fe…", "code": "7K3M-QX9T-2HVB", "expiresAt": "2027-01-10T09:00:00.000Z" }
}
```

| Field | Meaning |
|---|---|
| `status` | `null` only after a change, see above; never for the action `status` |
| `plan` | `null` when this account owns no family plan and no places |
| `plan.active` | `true` or `false` as the store says; `null`: the store could not be asked now. The list is right in every case |
| `plan.validUntil` | end of the paid time, `null` while not active |
| `plan.places` | places beside the owner: always 3 |
| `plan.members` | taken places, in a fixed order. `state` is `joined` or `invited`. An invitation that ran out is not listed and its place is free |
| `membership` | `null`, or `{ "active": true \| false \| null, "joinedAt": … }`: this account's place in somebody else's plan. `false`: the plan ended, or this account is restricted or too young now |
| `join` | may this account join or invite: `allowed`, `age_required`, `account_restricted` |
| `ownSubscription` | this account has a running subscription of its own beside the place (individual or Motion+, last stored state). Joining does not cancel it: the app must say that it goes on being charged until it is cancelled in the store |
| `invite` | only after `invite` |

The app must accept unknown fields.

## Errors

Body `{ "error": "<code>" }`. In the order they are checked, except that the two narrow limits of `join` and `invite` (below) count only a try that gets as far as the code or a free place, and that `join` asks the store about this account's own plan, if it has one, before it looks at the code:

| Status | `error` | When | What the app does |
|---|---|---|---|
| 405 | `method_not_allowed` | not `POST` | |
| 401 | `unauthorized` | no session, or the account is gone | sign in |
| 503 | `family_off` | the switch is off | hide the family screens |
| 503 | `server_unavailable` | sign-in service, database or setting not available | `status`: try again. Any other action: ask for `status` first, then try again if it is not done. Nearly always nothing was stored, but the database's own answer can have been lost |
| 429 | `rate_limited` | too many calls; header `Retry-After` in seconds | wait |
| 413 | `payload_too_large` | body too long | |
| 400 | `invalid_request` | shape, unknown app, action or field | |
| 409 | `account_changed` | `expectedUserId` is another account | reload |
| 403 | `age_required` | `invite`, `join`: no age stated | ask the age, then again |
| 403 | `account_restricted` | `invite`, `join`: waits for a parent's approval, or under 13 (an approval does not change that) | say so |
| 403 | `no_family_plan` | `invite`: no active family plan | offer the plan or a renewal |
| 409 | `places_full` | `invite`: all three places are taken | remove one first |
| 409 | `already_member` | `join`: this account holds a place | read `status`. Also the answer when a `join` is sent again because its first answer was lost |
| 409 | `owner_cannot_join` | `join`: this account has an active family plan, or the code is its own | |
| 404 | `invite_not_found` | `join`: wrong, used, taken back or run out. Not told apart on purpose | ask the owner for a new code |
| 409 | `plan_inactive` | `join`: the owner's plan is not active. The code stays good | tell the owner |
| 503 | `store_unavailable`, `store_not_configured` | `invite`, `join`: the store could not confirm the plan now | try again |

An `invite` whose answer was lost has made an invitation nobody knows the code of: `status` shows it, `remove` frees the place. So the app never repeats `invite` by itself. Everything else may be repeated.

Limits per account: 60 calls in 10 minutes; of them 10 `join` in 1 hour; 10 `invite` in 24 hours (this also keeps places from being handed round).

## Membership check

`motion-check-membership` keeps its request and its answer. For a member `active` and `anyActive` are `true` while the owner's plan is, and one field is added: `"familyMember": true` (only then; older apps ignore it). A person's own right is looked at first and needs nobody else's.
If the owner's plan cannot be checked now and the member has no other right, the answer is 503 (`store_unavailable`, `store_not_configured` or `membership_unavailable`), never "no": the app's offline time applies as for every member.
A removed member keeps access until the app's remembered answer runs out (10 minutes online, 7 days without a network), as after a refund today.

The member has no row in `motion_entitlements`, so a screen that reads "valid until" there shows no date for them.

## For a made-up server

Cases worth a journey: owner with three empty places; an open invitation; four people; the fifth (`places_full`); join, join again (`already_member`), wrong code; removed by the owner; left; plan ended (owner and member side); restricted teenager; no age; store not reachable (`active: null`); `invite` and `join` done with `status: null`; family switched off.

## On the server

- Table `motion_family_seats` (migrations `20270102130000`, `20270102130100`), reached only with the server key. Three places, one place per person and app, a code used once: keys and single statements of the database, so they hold for calls at the same moment.
- What is kept about a person: that an account has a place in another account's plan and since when; the owner's note (`label`); counters of the limits. Of a code only its SHA-256. All of it goes with either account. A used code is gone; an invitation that ran out is removed when the owner makes the next one.
- Log lines name a step and an error code, never a person, place, note or code.

**Before it is switched on** (each a live step of its own, on the founder's word): the two migrations; the functions `motion-family-plan`, `motion-check-membership`, `motion-verify-purchase`, `motion-store-notifications`; the store products in the same subscription group as the individual plan (otherwise a person can hold both); the privacy text says what the owner and a member learn about each other (that the place is taken, nothing else); then `MOTION_FAMILY_PLAN=on`.
**Way back:** unset `MOTION_FAMILY_PLAN`. Members lose access with their next check, owners keep theirs, places stay stored and count again when it is switched on. The functions may go back to the version before only while no family product is sold: that version does not know the product and would take the owner's right back.
