/**
 * Helpers shared across notification sources.
 *
 * Time-match logic, log writes, token loads, the per-day claim,
 * and the JS local-time-in-tz that mirrors the SQL helper.
 */

import type { SupabaseClient } from "npm:@supabase/supabase-js@2";
import { sendPush, type PushMessage, type PushOutcome } from "../push.ts";
import type {
  NotificationLogRow,
  NotificationSource,
} from "../types.ts";

type PushMessageBody = Omit<PushMessage, "to">;

export interface MatchedUser {
  user_id: string;
  /** The local date the match computed, which the claim stamps. */
  local_date: string;
}

export interface DeviceTokenRow {
  expo_token: string;
}

/**
 * JS-side equivalent of the SQL `local_time_in_tz()` helper. Returns
 * a Date whose component accessors (getHours, getDay, etc.) reflect
 * local-clock values in the given IANA tz. The Date's UTC value is
 * not meaningful — only its component slots are.
 *
 * Returns null on invalid TZ. The caller skips that user; client
 * self-heals on next foreground TZ sync.
 */
export function localTimeInTz(now: Date, tz: string): Date | null {
  try {
    const fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    });
    const parts = fmt.formatToParts(now);
    const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
    const y = parseInt(get("year"), 10);
    const m = parseInt(get("month"), 10) - 1;
    const d = parseInt(get("day"), 10);
    let h = parseInt(get("hour"), 10);
    if (h === 24) h = 0; // some Intl impls return "24" for midnight
    const min = parseInt(get("minute"), 10);
    const s = parseInt(get("second"), 10);
    return new Date(y, m, d, h, min, s);
  } catch {
    return null;
  }
}

export function formatLocalDate(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export async function loadTokens(
  admin: SupabaseClient,
  userId: string,
): Promise<DeviceTokenRow[]> {
  const { data, error } = await admin
    .from("device_tokens")
    .select("expo_token")
    .eq("user_id", userId);
  if (error) {
    // Throw so the per-user try/catch in the source dispatcher
    // increments errors.
    throw new Error(`loadTokens failed: ${error.message}`);
  }
  return (data ?? []) as DeviceTokenRow[];
}

export async function logRow(
  admin: SupabaseClient,
  row: NotificationLogRow,
): Promise<void> {
  const { error } = await admin.from("notification_log").insert(row);
  if (error) {
    console.error("[notifications] failed to write log row", error);
  }
}

export type LastFiredColumn =
  | "reviews_last_fired_local_date"
  | "in_progress_last_fired_local_date";

/**
 * Claim the user's reminder for this source and local date. One
 * conditional UPDATE: it stamps the date only where the stored one is
 * null or earlier, and returns the row it changed. Of two callers in
 * the same minute, the second waits on the first's row lock, then
 * Postgres re-checks the WHERE against the new date and updates
 * nothing. Returns true only for the caller that won.
 */
export async function claimDay(
  admin: SupabaseClient,
  userId: string,
  column: LastFiredColumn,
  localDate: string,
): Promise<boolean> {
  const { data, error } = await admin
    .from("notification_preferences")
    .update({ [column]: localDate })
    .eq("user_id", userId)
    .or(`${column}.is.null,${column}.lt.${localDate}`)
    .select("user_id");
  if (error) {
    throw new Error(`claimDay failed: ${error.message}`);
  }
  return data.length > 0;
}

/**
 * Send a push to every device token for the user, log per-token
 * outcomes, and clean up dead tokens. Returns true if at least one
 * push succeeded.
 */
export async function sendToAllTokens(
  admin: SupabaseClient,
  userId: string,
  source: NotificationSource,
  msg: PushMessageBody,
  tokens: DeviceTokenRow[],
): Promise<boolean> {
  let anySent = false;
  for (const t of tokens) {
    const outcome: PushOutcome = await sendPush({
      ...msg,
      to: t.expo_token,
    });

    if (outcome.status === "sent") {
      anySent = true;
      await logRow(admin, {
        user_id: userId,
        source,
        status: "sent",
        body: msg.body,
        expo_ticket: outcome.ticketId,
      });
    } else if (outcome.status === "token-error") {
      await admin.from("device_tokens").delete().eq("expo_token", t.expo_token);
      await logRow(admin, {
        user_id: userId,
        source,
        status: "token-error",
        body: msg.body,
        error: outcome.error,
      });
    } else {
      await logRow(admin, {
        user_id: userId,
        source,
        status: "send-error",
        body: msg.body,
        error: outcome.error,
      });
    }
  }
  return anySent;
}
