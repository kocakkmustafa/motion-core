// The only code that names the Ostinato progress table (O2-083). The service
// role passes over row level security, so THIS module is what keeps two people
// apart: the owner is bound once, every statement filters by it or sets it,
// and every row that comes back is checked against it.
// Design: docs/sync/O2-082-D-progress-table-and-service.md, sections 3.1, 3.3.
import type { SupabaseClient } from "npm:@supabase/supabase-js@2.117.1";

const TABLE = "motion_ostinato_progress";
const RECORD_COLUMNS =
  "user_id,course_id,lesson_id,generation,deleted,version_tag,seq,device_id,format,payload_chars,payload";
const USAGE_COLUMNS = "user_id,course_id,lesson_id,seq,payload_chars";

/** Below the project's `max_rows` (1000), which would cut a page silently. */
export const USAGE_PAGE = 500;

export interface LessonKey {
  readonly courseId: string;
  readonly lessonId: string;
}

/** The columns a write names, apart from the owner and the key. */
export interface RowValues {
  generation: number;
  deleted: boolean;
  version_tag: string;
  seq: number;
  device_id: string;
  written_at: string;
  format: number;
  payload_chars: number;
  payload: string | null;
}

export interface StoredRow extends Omit<RowValues, "written_at"> {
  user_id: string;
  course_id: string;
  lesson_id: string;
}

/** What the account holds: rows, payload characters and the highest `seq`. */
export interface Usage {
  rows: number;
  chars: number;
  seq: number;
}

/**
 * - "written": this statement stored the row.
 * - "stale": another write came first; nothing changed.
 * - "refused": the database will never take these values (size or range).
 * - "gone": the account does not exist any more.
 */
export type WriteOutcome = "written" | "stale" | "refused" | "gone";

/** The database gave no usable answer. Carries a step and an error code only. */
export class ProgressUnavailable extends Error {
  constructor(readonly step: string, readonly code: string | null = null) {
    super("progress_unavailable");
  }
}

export function errorCode(error: unknown): string | null {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[A-Za-z0-9]{1,10}$/.test(code)
    ? code
    : null;
}

export function progressTable(userId: string, admin: SupabaseClient) {
  if (!/^[0-9a-f-]{36}$/.test(userId)) throw new ProgressUnavailable("owner");

  /** The rows of an answer, or an exception. A foreign row is never returned. */
  function own<T extends { user_id: string }>(
    step: string,
    data: unknown,
    error: unknown,
  ): T[] {
    if (error) throw new ProgressUnavailable(step, errorCode(error));
    if (!Array.isArray(data) || data.some((row) => row?.user_id !== userId)) {
      throw new ProgressUnavailable(step);
    }
    return data as T[];
  }

  /**
   * One page in key order. The exact count of what remains is asked for in the
   * same statement, so an answer that was cut short is an error, never the end.
   */
  async function page<T extends { user_id: string }>(
    step: string,
    columns: string,
    after: LessonKey | null,
    size: number,
  ): Promise<{ rows: T[]; more: boolean }> {
    let query = admin.from(TABLE).select(columns, { count: "exact" })
      .eq("user_id", userId);
    if (after) {
      const { courseId, lessonId } = after;
      // Both go into a filter expression: plain key characters only.
      if (!/^[a-z0-9-]+$/.test(courseId + lessonId)) {
        throw new ProgressUnavailable(step);
      }
      query = query.or(
        `course_id.gt.${courseId},and(course_id.eq.${courseId},lesson_id.gt.${lessonId})`,
      );
    }
    const { data, error, count } = await query
      .order("course_id").order("lesson_id").limit(size);
    const rows = own<T>(step, data, error);
    if (typeof count !== "number" || rows.length !== Math.min(size, count)) {
      throw new ProgressUnavailable(step);
    }
    return { rows, more: count > rows.length };
  }

  return {
    async read(key: LessonKey): Promise<StoredRow | null> {
      const { data, error } = await admin.from(TABLE).select(RECORD_COLUMNS)
        .eq("user_id", userId)
        .eq("course_id", key.courseId)
        .eq("lesson_id", key.lessonId);
      const rows = own<StoredRow>("read", data, error);
      if (rows.length > 1) throw new ProgressUnavailable("read");
      return rows[0] ?? null;
    },

    page(after: LessonKey | null, size: number) {
      return page<StoredRow>("page", RECORD_COLUMNS, after, size);
    },

    async usage(): Promise<Usage> {
      const usage: Usage = { rows: 0, chars: 0, seq: 0 };
      let after: LessonKey | null = null;
      for (;;) {
        const { rows, more }: { rows: StoredRow[]; more: boolean } = await page(
          "usage",
          USAGE_COLUMNS,
          after,
          USAGE_PAGE,
        );
        for (const row of rows) {
          usage.rows++;
          usage.chars += row.payload_chars;
          usage.seq = Math.max(usage.seq, row.seq);
        }
        const last = rows.at(-1);
        if (!more || !last) return usage;
        after = { courseId: last.course_id, lessonId: last.lesson_id };
      }
    },

    async insert(key: LessonKey, values: RowValues): Promise<WriteOutcome> {
      const { error } = await admin.from(TABLE).insert({
        ...values,
        user_id: userId,
        course_id: key.courseId,
        lesson_id: key.lessonId,
      });
      if (!error) return "written";
      if (error.code === "23505") return "stale";
      if (error.code === "23503") return "gone";
      return refusedOrThrow("insert", error);
    },

    /** Compares the version and writes in ONE statement. */
    async update(
      key: LessonKey,
      baseTag: string,
      values: RowValues,
    ): Promise<WriteOutcome> {
      const { data, error } = await admin.from(TABLE).update(values)
        .eq("user_id", userId)
        .eq("course_id", key.courseId)
        .eq("lesson_id", key.lessonId)
        .eq("version_tag", baseTag)
        .select("user_id");
      if (error) return refusedOrThrow("update", error);
      return own("update", data, null).length === 1 ? "written" : "stale";
    },
  };
}

export type ProgressTable = ReturnType<typeof progressTable>;

/** Too long (22001) or outside a check (23514): sending again changes nothing. */
function refusedOrThrow(step: string, error: unknown): "refused" {
  const code = errorCode(error);
  if (code === "22001" || code === "23514") return "refused";
  throw new ProgressUnavailable(step, code);
}
