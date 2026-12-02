import type { SupabaseClient } from "@supabase/supabase-js";
import type { Request, Response } from "express";

export const ACTIVITY_CATEGORIES = [
  "reporter",
  "news",
  "tags",
  "membership",
  "payments",
  "accounts",
  "photos",
  "security",
] as const;

export type ActivityCategory = (typeof ACTIVITY_CATEGORIES)[number];

export interface ActivityActor {
  id: string;
  email: string;
}

export interface ActivityEntry {
  actor?: ActivityActor;
  category: ActivityCategory;
  action: string;
  targetType: string;
  targetId?: string | number | null;
  targetName?: string | null;
  summary: string;
  changedFields?: string[];
  reporterId?: string | null;
  serialNumber?: string | null;
}

export function actorFrom(req: Request, res: Response, fallbackId = "system", fallbackEmail = "system"): ActivityActor {
  const actor = res.locals?.actor as ActivityActor | undefined;
  if (actor?.id) return actor;
  const headerEmail = typeof req.headers["x-admin-nfc"] === "string" ? "owner-nfc" : fallbackEmail;
  return { id: fallbackId, email: headerEmail };
}

/** Records an administrative or security mutation in unified activity_log without aborting the saved mutation on insert failure. */
export async function recordActivity(db: SupabaseClient, entry: ActivityEntry): Promise<void> {
  try {
    if (typeof db?.from !== "function") return;
    const table = db.from("activity_log") as unknown as { insert?: (row: unknown) => Promise<{ error?: { message: string } | null }> };
    if (typeof table?.insert !== "function") return;
    const targetName = String(entry.targetName ?? "").slice(0, 160);
    const { error } = await table.insert({
      actor_id: entry.actor?.id || "00000000-0000-0000-0000-000000000000",
      actor_email: (entry.actor?.email || "system").slice(0, 160),
      reporter_id: entry.reporterId ?? null,
      reporter_name: entry.category === "reporter" ? targetName : targetName,
      serial_number: (entry.serialNumber ?? "").slice(0, 80),
      action: entry.action.slice(0, 80),
      changed_fields: (entry.changedFields ?? []).slice(0, 24),
      category: entry.category,
      target_type: entry.targetType.slice(0, 60),
      target_id: entry.targetId == null ? "" : String(entry.targetId).slice(0, 120),
      target_name: targetName,
      summary: entry.summary.slice(0, 400),
    });
    if (error) console.error("activity_log insert failed:", error.message);
  } catch (err) {
    console.error("activity_log insert error:", err);
  }
}
