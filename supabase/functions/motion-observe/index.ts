import { createClient } from "npm:@supabase/supabase-js@2.117.1";
import { clientOptions, secretKey } from "../_shared/motion_api_keys.ts";
import {
  CRASH_GLOBAL_LIMIT_PER_DAY,
  DEVICE_LIMIT_PER_DAY,
  GLOBAL_LIMIT_PER_DAY,
  observationMode,
  observationResponse,
  parseObservation,
  readBoundedBody,
} from "../_shared/motion_observation.ts";
import { noteHealth } from "../_shared/motion_health_note.ts";
import { errorCode } from "../_shared/motion_ostinato_progress_table.ts";
import {
  deliver,
  parseRecipient,
  RECIPIENT_CRASH_LIMIT_PER_DAY,
} from "../_shared/motion_observation_recipient.ts";

// Observation channel (OST-133; client half OST-007). A device without an
// account sends one event: a product counter, or a crash (error class + the
// application's own stack frames). No bearer token (verify_jwt = false): the
// app has no session when it fails. Everything is validated against a closed
// vocabulary first (_shared/motion_observation.ts); the database CHECK
// constraints are the second gate. Nothing of the request is echoed back, no
// request value is logged, and no address of the sender is read or stored.
//
// Switched off until MOTION_OBSERVE_MODE says "crash" or "all" (O2-097); while
// it is off the body is not even read. A stored crash report is also passed on
// when a recipient is set (_shared/motion_observation_recipient.ts); by default
// none is. What may be received, kept and passed on, from whom and for how
// long: _shared/motion_observation_fields.v1.json and
// docs/compliance/GOZLEM-KANALI.md.
//
// Ceilings per UTC day, taken in the same transaction as the write: per
// device (a digest of the install marker with the day's salt, never stored)
// and global (counters and crashes have separate global ceilings). At a
// ceiling the answer is 429 and nothing is written. When the
// limiter or the database fails the answer is 503 and the event is LOST
// (fail-closed): this channel is not on the payment or learning path.
// Known limit: an attacker can make up install markers, so the global ceiling
// is what bounds the table; when it is full, genuine events are refused until
// the next UTC day.

Deno.serve(async (request: Request) => {
  const now = new Date();
  if (request.method !== "POST") {
    return Response.json({ error: "method_not_allowed" }, {
      status: 405,
      headers: { Allow: "POST" },
    });
  }
  const mode = observationMode(Deno.env.get("MOTION_OBSERVE_MODE"));
  if (mode === "off") return observationResponse("off", now);
  const raw = await readBoundedBody(request);
  if (raw === "too_large" || raw === "unreadable") {
    return observationResponse(raw, now);
  }
  const parsed = parseObservation(raw);
  if (!parsed.ok) {
    return Response.json({ error: parsed.error }, { status: parsed.status });
  }
  const observation = parsed.observation;
  const crash = observation.kind === "crash";
  if (!crash && mode !== "all") return observationResponse("off", now);
  const recipient = crash
    ? parseRecipient(Deno.env.get("MOTION_OBSERVE_RECIPIENT_DSN"))
    : null;
  if (recipient === "invalid") {
    // A wrong address must show at once, not look like "no crashes".
    console.error(JSON.stringify({
      event: "motion_observation_recipient_invalid",
    }));
    return observationResponse("unavailable", now);
  }
  const url = Deno.env.get("SUPABASE_URL");
  const serviceKey = secretKey();
  if (!url || !serviceKey) return observationResponse("unavailable", now);
  const admin = createClient(url, serviceKey, clientOptions(serviceKey));
  const { data, error } = await admin.rpc("motion_observation_record", {
    p_device_token: parsed.deviceToken,
    p_day: now.toISOString().slice(0, 10),
    p_device_limit: DEVICE_LIMIT_PER_DAY,
    p_global_limit: GLOBAL_LIMIT_PER_DAY,
    p_crash_limit: recipient
      ? RECIPIENT_CRASH_LIMIT_PER_DAY
      : CRASH_GLOBAL_LIMIT_PER_DAY,
    p_app_version: observation.appVersion,
    p_platform: observation.platform,
    p_kind: observation.kind,
    p_counter_name: crash ? null : observation.counterName,
    p_error_class: crash ? observation.errorClass : null,
    p_frames: crash ? observation.frames : null,
  });
  if (error) {
    // One line, no data: the class of the failure only.
    console.error(JSON.stringify({
      event: "motion_observation_failed",
      code: errorCode(error) ?? "unknown",
    }));
    // For the health alarm (O2-099); does nothing while that is off.
    noteHealth("observe");
    return observationResponse("unavailable", now);
  }
  if (data === "limit") return observationResponse("limit", now);
  if (data !== "ok") return observationResponse("unavailable", now);
  if (crash && recipient) {
    const failure = await deliver(recipient, observation, now);
    if (failure !== null) {
      console.error(JSON.stringify({
        event: "motion_observation_delivery_failed",
        code: failure,
      }));
      noteHealth("recipient");
    }
  }
  return observationResponse("ok", now);
});
