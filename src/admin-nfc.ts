import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import type { Express, Request, RequestHandler, Response } from "express";
import rateLimit from "express-rate-limit";
import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import { actorFrom, recordActivity } from "./audit.js";

const NFC_PAYLOAD_PREFIX = "96hd-nfc:v1:";
const NFC_SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const CHALLENGE_TTL_MS = 5 * 60 * 1000;

export interface NfcServices {
  db: SupabaseClient;
  ownerId: string;
  nfcAuth?: boolean;
}

const pinSchema = z.string().min(6, "PIN must be 6-32 characters.").max(32, "PIN must be 6-32 characters.");
const loginBody = z.object({
  payload: z.string().min(10).max(256),
  pin: pinSchema,
  uid: z.string().max(128).optional(),
});
const rotateConfirmBody = z.object({
  credentialId: z.uuid(),
  payload: z.string().min(10).max(256).optional(),
});
const challengeCreateBody = z.object({
  verifierHash: z.string().regex(/^[0-9a-f]{64}$/i, "Invalid verifier hash."),
});
const challengeClaimBody = z.object({
  verifier: z.string().min(16).max(256),
});
const updatePinBody = z.object({
  pin: pinSchema,
  currentPin: z.string().min(1).max(32).optional(),
});
const enrollBody = z.object({
  label: z.string().trim().min(1, "Enter a card label.").max(80),
  pin: pinSchema,
});

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function safeEqualHex(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b || a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

function hashPin(pin: string, salt = randomBytes(16).toString("hex")) {
  return { salt, hash: scryptSync(pin, salt, 64).toString("hex") };
}

function verifyPinHash(pin: string, salt: string | null | undefined, expectedHash: string | null | undefined): boolean {
  if (!salt || !expectedHash) return false;
  const computed = scryptSync(pin, salt, 64);
  const expected = Buffer.from(expectedHash, "hex");
  return computed.length === expected.length && timingSafeEqual(computed, expected);
}

function parseCardPayload(payload: string): { credentialId: string; secret: string } | null {
  const trimmed = payload.trim();
  if (!trimmed.startsWith(NFC_PAYLOAD_PREFIX)) return null;
  const rest = trimmed.slice(NFC_PAYLOAD_PREFIX.length);
  const idx = rest.indexOf(".");
  if (idx <= 0) return null;
  const credentialId = rest.slice(0, idx);
  const secret = rest.slice(idx + 1);
  if (!z.uuid().safeParse(credentialId).success || secret.length < 16) return null;
  return { credentialId, secret };
}

function makeSecret(): { secret: string; secretHash: string; payload: (id: string) => string } {
  const secret = randomBytes(32).toString("base64url");
  return { secret, secretHash: sha256(secret), payload: (id: string) => `${NFC_PAYLOAD_PREFIX}${id}.${secret}` };
}

async function logNfcEvent(
  db: SupabaseClient,
  ownerId: string,
  eventType: string,
  detail: Record<string, unknown>,
  credentialId?: string | null,
) {
  try {
    await db.from("admin_nfc_events").insert({
      owner_id: ownerId,
      credential_id: credentialId ?? null,
      event_type: eventType,
      detail,
    });
  } catch (err) {
    console.error("admin_nfc_events insert error:", err);
  }
}

async function issueNfcSession(db: SupabaseClient, ownerId: string, credentialId: string) {
  const token = randomBytes(32).toString("base64url");
  const tokenHash = sha256(token);
  const expiresAt = new Date(Date.now() + NFC_SESSION_TTL_MS).toISOString();
  const { error } = await db.from("admin_nfc_sessions").insert({
    owner_id: ownerId,
    credential_id: credentialId,
    token_hash: tokenHash,
    expires_at: expiresAt,
  });
  if (error) throw error;
  return { token, expiresAt };
}

async function verifyCardAndRotate(
  db: SupabaseClient,
  ownerId: string,
  input: { payload: string; pin: string; uid?: string },
  source: "login" | "desktop-approve",
) {
  const parsed = parseCardPayload(input.payload);
  if (!parsed) {
    return { ok: false as const, status: 401, code: "INVALID_CARD", error: "Unrecognized NTAG215 security card." };
  }

  const { data: config, error: cfgError } = await db
    .from("admin_nfc_config")
    .select("pin_hash, pin_salt")
    .eq("owner_id", ownerId)
    .maybeSingle();

  if (cfgError && (cfgError.code === "PGRST205" || cfgError.code === "42P01")) {
    return {
      ok: false as const,
      status: 503,
      code: "NFC_UNAVAILABLE",
      error: "NFC card sign-in is not available right now. Sign in with email or Google.",
    };
  }

  if (!verifyPinHash(input.pin, config?.pin_salt, config?.pin_hash)) {
    await logNfcEvent(db, ownerId, "pin_failed", { source }, parsed.credentialId);
    await recordActivity(db, {
      actor: { id: ownerId, email: "nfc-login" },
      category: "security",
      action: "pin_failed",
      targetType: "nfc_card",
      targetId: parsed.credentialId,
      summary: `Rejected NFC ${source}: invalid Admin Step-Up PIN`,
    });
    return { ok: false as const, status: 401, code: "INVALID_PIN", error: "Invalid Admin NFC PIN." };
  }

  const { data: cred } = await db
    .from("admin_nfc_credentials")
    .select("id, owner_id, label, secret_hash, previous_secret_hash, pending_secret_hash, uid_hash, tap_count, active, revoked_at")
    .eq("id", parsed.credentialId)
    .eq("owner_id", ownerId)
    .maybeSingle();

  if (!cred || !cred.active || cred.revoked_at) {
    await logNfcEvent(db, ownerId, "rejected", { reason: "inactive_or_missing", source }, cred?.id ?? null);
    return { ok: false as const, status: 401, code: "CARD_REVOKED", error: "This security card is inactive or revoked." };
  }

  const normalizedUid = input.uid?.trim().toLowerCase();
  const uidHash = normalizedUid ? sha256(normalizedUid) : null;
  if (cred.uid_hash && uidHash && !safeEqualHex(cred.uid_hash, uidHash)) {
    await logNfcEvent(db, ownerId, "uid_mismatch", { source }, cred.id);
    await recordActivity(db, {
      actor: { id: ownerId, email: `nfc:${cred.label}` },
      category: "security",
      action: "uid_mismatch",
      targetType: "nfc_card",
      targetId: cred.id,
      targetName: cred.label,
      summary: `Rejected "${cred.label}": hardware UID mismatch`,
    });
    return { ok: false as const, status: 403, code: "UID_MISMATCH", error: "Card UID does not match the enrolled tag." };
  }

  const presentedHash = sha256(parsed.secret);
  const matchesCurrent = safeEqualHex(presentedHash, cred.secret_hash);
  const matchesPending = safeEqualHex(presentedHash, cred.pending_secret_hash);
  const matchesPrevious = !matchesCurrent && !matchesPending && safeEqualHex(presentedHash, cred.previous_secret_hash);

  if (matchesPrevious) {
    const nowIso = new Date().toISOString();
    await Promise.all([
      db.from("admin_nfc_credentials").update({ active: false, revoked_at: nowIso }).eq("id", cred.id).eq("owner_id", ownerId),
      db.from("admin_nfc_sessions").update({ revoked_at: nowIso }).eq("credential_id", cred.id).eq("owner_id", ownerId).is("revoked_at", null),
      logNfcEvent(db, ownerId, "clone_detected", { label: cred.label, source }, cred.id),
      recordActivity(db, {
        actor: { id: ownerId, email: `nfc:${cred.label}` },
        category: "security",
        action: "clone_alert",
        targetType: "nfc_card",
        targetId: cred.id,
        targetName: cred.label,
        summary: `CLONE ALERT: retired secret replayed for "${cred.label}"; card disabled & sessions revoked`,
      }),
    ]);
    return {
      ok: false as const,
      status: 403,
      code: "CLONE_DETECTED",
      error: "Clone alert: an outdated secret was presented. All sessions were revoked and this card was disabled.",
    };
  }

  if (!matchesCurrent && !matchesPending) {
    await logNfcEvent(db, ownerId, "secret_mismatch", { label: cred.label, source }, cred.id);
    return { ok: false as const, status: 401, code: "INVALID_CARD_SECRET", error: "Security card secret check failed." };
  }

  const next = makeSecret();
  const nextTapCount = (cred.tap_count ?? 0) + (matchesPending ? 1 : 0);
  const updates: Record<string, unknown> = {
    pending_secret_hash: next.secretHash,
    last_used_at: new Date().toISOString(),
  };
  if (matchesPending) {
    updates.previous_secret_hash = cred.secret_hash;
    updates.secret_hash = cred.pending_secret_hash;
    updates.tap_count = nextTapCount;
    await logNfcEvent(db, ownerId, "rotation_recovered", { label: cred.label, tapCount: nextTapCount }, cred.id);
  }
  await db.from("admin_nfc_credentials").update(updates).eq("id", cred.id).eq("owner_id", ownerId);

  return {
    ok: true as const,
    credential: { id: cred.id, label: cred.label },
    nextPayload: next.payload(cred.id),
  };
}

/** Authenticates an incoming admin request using the optional X-Admin-Nfc hardware session header. */
export async function authenticateNfcSession(req: Request, services: NfcServices): Promise<{ id: string; email: string } | null> {
  if (!services.nfcAuth) return null;
  const raw = req.headers["x-admin-nfc"];
  const token = typeof raw === "string" ? raw.trim() : "";
  if (!token) return null;

  const { data: session } = await services.db
    .from("admin_nfc_sessions")
    .select("id, owner_id, credential_id, expires_at, revoked_at")
    .eq("token_hash", sha256(token))
    .eq("owner_id", services.ownerId)
    .is("revoked_at", null)
    .maybeSingle();

  if (!session || new Date(session.expires_at).getTime() <= Date.now()) return null;

  const { data: cred } = await services.db
    .from("admin_nfc_credentials")
    .select("id, label, active, revoked_at")
    .eq("id", session.credential_id)
    .eq("owner_id", services.ownerId)
    .maybeSingle();

  if (!cred || !cred.active || cred.revoked_at) return null;

  void services.db
    .from("admin_nfc_sessions")
    .update({ last_seen_at: new Date().toISOString() })
    .eq("id", session.id);

  return { id: services.ownerId, email: `nfc:${cred.label}` };
}

/** Public passwordless NFC sign-in endpoints (mounted strictly before the /api/admin auth middleware). */
export function mountPublicAdminNfc(app: Express, services: NfcServices | undefined, publicLimiter: RequestHandler) {
  const verifyLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 10,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: "Too many NFC sign-in attempts. Wait 15 minutes and try again." },
  });

  app.post("/api/auth/admin-nfc/login", verifyLimiter, async (req: Request, res: Response) => {
    if (!services) return void res.status(503).json({ error: "API unavailable." });
    const parsed = loginBody.safeParse(req.body);
    if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || "Invalid NFC login request." });

    const check = await verifyCardAndRotate(services.db, services.ownerId, parsed.data, "login");
    if (!check.ok) return void res.status(check.status).json({ error: check.error, code: check.code });

    try {
      const session = await issueNfcSession(services.db, services.ownerId, check.credential.id);
      await logNfcEvent(services.db, services.ownerId, "verified", { label: check.credential.label, mode: "direct" }, check.credential.id);
      await recordActivity(services.db, {
        actor: { id: services.ownerId, email: `nfc:${check.credential.label}` },
        category: "security",
        action: "nfc_login",
        targetType: "nfc_card",
        targetId: check.credential.id,
        targetName: check.credential.label,
        summary: `Signed in via NFC card "${check.credential.label}"`,
      });
      res.json({
        token: session.token,
        expiresAt: session.expiresAt,
        credentialId: check.credential.id,
        label: check.credential.label,
        nextPayload: check.nextPayload,
      });
    } catch {
      res.status(500).json({ error: "Could not issue NFC admin session." });
    }
  });

  app.post("/api/auth/admin-nfc/rotate-confirm", publicLimiter, async (req: Request, res: Response) => {
    if (!services) return void res.status(503).json({ error: "API unavailable." });
    const parsed = rotateConfirmBody.safeParse(req.body);
    if (!parsed.success) return void res.status(400).json({ error: "Invalid rotation confirmation." });

    const { data: cred } = await services.db
      .from("admin_nfc_credentials")
      .select("id, label, secret_hash, pending_secret_hash, tap_count")
      .eq("id", parsed.data.credentialId)
      .eq("owner_id", services.ownerId)
      .eq("active", true)
      .maybeSingle();

    if (!cred || !cred.pending_secret_hash) {
      return void res.status(409).json({ error: "No pending key rotation found." });
    }

    let authorized = false;
    if (parsed.data.payload) {
      const card = parseCardPayload(parsed.data.payload);
      authorized = Boolean(card && card.credentialId === cred.id && safeEqualHex(sha256(card.secret), cred.pending_secret_hash));
    }
    if (!authorized) {
      const sessionActor = await authenticateNfcSession(req, { ...services, nfcAuth: true });
      authorized = Boolean(sessionActor);
    }
    if (!authorized) {
      return void res.status(401).json({ error: "Rotation confirmation rejected." });
    }

    const nextTapCount = (cred.tap_count ?? 0) + 1;
    await services.db
      .from("admin_nfc_credentials")
      .update({
        previous_secret_hash: cred.secret_hash,
        secret_hash: cred.pending_secret_hash,
        pending_secret_hash: null,
        tap_count: nextTapCount,
      })
      .eq("id", cred.id)
      .eq("owner_id", services.ownerId);

    await logNfcEvent(services.db, services.ownerId, "rotated", { label: cred.label, tapCount: nextTapCount }, cred.id);
    res.json({ ok: true });
  });

  app.post("/api/auth/admin-nfc/desktop-challenge", publicLimiter, async (req: Request, res: Response) => {
    if (!services) return void res.status(503).json({ error: "API unavailable." });
    const parsed = challengeCreateBody.safeParse(req.body);
    if (!parsed.success) return void res.status(400).json({ error: "Invalid verifier hash." });

    const expiresAt = new Date(Date.now() + CHALLENGE_TTL_MS).toISOString();
    const { data, error } = await services.db
      .from("admin_nfc_challenges")
      .insert({
        owner_id: services.ownerId,
        verifier_hash: parsed.data.verifierHash.toLowerCase(),
        status: "pending",
        expires_at: expiresAt,
      })
      .select("id, expires_at")
      .single();

    if (error || !data) {
      const missingSchema = error?.code === "PGRST205" || error?.code === "42P01";
      return void res.status(missingSchema ? 503 : 500).json({
        ...(missingSchema ? { code: "NFC_UNAVAILABLE" } : {}),
        error: missingSchema
          ? "NFC card sign-in is not available right now. Sign in with email or Google."
          : "Could not start NFC sign-in right now.",
      });
    }
    res.status(201).json({ challengeId: data.id, expiresAt: data.expires_at });
  });

  app.post("/api/auth/admin-nfc/desktop-challenge/:id/approve", verifyLimiter, async (req: Request, res: Response) => {
    if (!services) return void res.status(503).json({ error: "API unavailable." });
    const id = z.uuid().safeParse(req.params.id);
    if (!id.success) return void res.status(400).json({ error: "Invalid challenge ID." });

    const parsed = loginBody.safeParse(req.body);
    if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || "Invalid approval request." });

    const { data: challenge } = await services.db
      .from("admin_nfc_challenges")
      .select("id, status, expires_at")
      .eq("id", id.data)
      .eq("owner_id", services.ownerId)
      .maybeSingle();

    if (!challenge) return void res.status(404).json({ error: "Sign-in challenge not found." });
    if (challenge.status !== "pending") return void res.status(409).json({ error: "Challenge was already used." });
    if (new Date(challenge.expires_at).getTime() <= Date.now()) return void res.status(410).json({ error: "Challenge expired." });

    const check = await verifyCardAndRotate(services.db, services.ownerId, parsed.data, "desktop-approve");
    if (!check.ok) return void res.status(check.status).json({ error: check.error, code: check.code });

    await services.db
      .from("admin_nfc_challenges")
      .update({ status: "approved", approved_credential_id: check.credential.id })
      .eq("id", id.data)
      .eq("owner_id", services.ownerId)
      .eq("status", "pending");

    await logNfcEvent(services.db, services.ownerId, "desktop_approved", { label: check.credential.label, challengeId: id.data }, check.credential.id);
    res.json({ ok: true, credentialId: check.credential.id, nextPayload: check.nextPayload });
  });

  app.post("/api/auth/admin-nfc/desktop-challenge/:id/claim", publicLimiter, async (req: Request, res: Response) => {
    if (!services) return void res.status(503).json({ error: "API unavailable." });
    const id = z.uuid().safeParse(req.params.id);
    if (!id.success) return void res.status(400).json({ error: "Invalid challenge ID." });

    const parsed = challengeClaimBody.safeParse(req.body);
    if (!parsed.success) return void res.status(400).json({ error: "Invalid verifier." });

    const { data: challenge } = await services.db
      .from("admin_nfc_challenges")
      .select("id, verifier_hash, status, approved_credential_id, expires_at")
      .eq("id", id.data)
      .eq("owner_id", services.ownerId)
      .maybeSingle();

    if (!challenge) return void res.status(404).json({ error: "Sign-in challenge not found." });
    if (!safeEqualHex(sha256(parsed.data.verifier), challenge.verifier_hash)) {
      return void res.status(401).json({ error: "Challenge verifier mismatch." });
    }
    if (new Date(challenge.expires_at).getTime() <= Date.now()) {
      return void res.status(410).json({ error: "Sign-in challenge expired.", code: "CHALLENGE_EXPIRED" });
    }
    if (challenge.status === "pending") {
      return void res.status(409).json({ pending: true, code: "CHALLENGE_PENDING", error: "Waiting for mobile NFC tap approval." });
    }
    if (challenge.status !== "approved" || !challenge.approved_credential_id) {
      return void res.status(409).json({ error: "Challenge already claimed." });
    }

    const session = await issueNfcSession(services.db, services.ownerId, challenge.approved_credential_id);
    await services.db
      .from("admin_nfc_challenges")
      .update({ status: "claimed", issued_token_hash: sha256(session.token) })
      .eq("id", challenge.id)
      .eq("owner_id", services.ownerId)
      .eq("status", "approved");

    await recordActivity(services.db, {
      actor: { id: services.ownerId, email: "owner-nfc" },
      category: "security",
      action: "nfc_desktop_login",
      targetType: "nfc_card",
      targetId: challenge.approved_credential_id,
      summary: "Signed in on desktop via approved mobile NFC tap",
    });

    res.json({ token: session.token, expiresAt: session.expiresAt });
  });
}

/** Owner-protected NFC credential management + unified session status routes (mounted inside /api/admin). */
export function mountProtectedAdminNfc(app: Express, services: NfcServices | undefined) {
  app.get("/api/admin/session", async (req: Request, res: Response) => {
    if (!services) return void res.status(503).json({ error: "API unavailable." });
    const actor = actorFrom(req, res, services.ownerId, "owner");
    const authMethod = typeof req.headers["x-admin-nfc"] === "string" ? "nfc" : "supabase";

    let hasPin = false;
    let credentialCount = 0;
    if (services.nfcAuth) {
      try {
        const [{ data: cfg }, { count }] = await Promise.all([
          services.db.from("admin_nfc_config").select("pin_hash").eq("owner_id", services.ownerId).maybeSingle(),
          services.db.from("admin_nfc_credentials").select("id", { count: "exact", head: true }).eq("owner_id", services.ownerId).eq("active", true),
        ]);
        hasPin = Boolean(cfg?.pin_hash);
        credentialCount = count ?? 0;
      } catch {
        /* Fallback cleanly when optional NFC auth tables are absent in minimal test mocks. */
      }
    }

    res.json({
      owner: true,
      email: actor.email,
      user: { id: services.ownerId },
      authMethod,
      hasPin,
      credentialCount,
      nfcConfigured: credentialCount > 0,
    });
  });

  app.get("/api/admin/nfc/credentials", async (_req: Request, res: Response) => {
    if (!services) return void res.status(503).json({ error: "API unavailable." });
    const [{ data: cfg }, { data: creds, error }, { data: events }] = await Promise.all([
      services.db.from("admin_nfc_config").select("pin_hash").eq("owner_id", services.ownerId).maybeSingle(),
      services.db
        .from("admin_nfc_credentials")
        .select("id, label, active, tap_count, created_at, last_used_at, uid_hash")
        .eq("owner_id", services.ownerId)
        .order("created_at", { ascending: false }),
      services.db
        .from("admin_nfc_events")
        .select("id, created_at, event_type, detail")
        .eq("owner_id", services.ownerId)
        .order("created_at", { ascending: false })
        .order("id", { ascending: false })
        .limit(20),
    ]);

    if (error) {
      if (error.code === "PGRST205" || error.code === "42P01") {
        return void res.json({ hasPin: false, credentials: [], events: [] });
      }
      return void res.status(500).json({ error: "Could not load NFC security keys." });
    }
    res.json({
      hasPin: Boolean(cfg?.pin_hash),
      credentials: (creds ?? []).map(({ uid_hash, ...rest }) => ({ ...rest, has_uid: Boolean(uid_hash) })),
      events: events ?? [],
    });
  });

  app.post("/api/admin/nfc/pin", async (req: Request, res: Response) => {
    if (!services) return void res.status(503).json({ error: "API unavailable." });
    const parsed = updatePinBody.safeParse(req.body);
    if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || "Invalid PIN." });

    const { data: cfg } = await services.db
      .from("admin_nfc_config")
      .select("pin_hash, pin_salt")
      .eq("owner_id", services.ownerId)
      .maybeSingle();

    if (cfg?.pin_hash && !verifyPinHash(parsed.data.currentPin || "", cfg.pin_salt, cfg.pin_hash)) {
      return void res.status(401).json({ error: "Current Admin NFC PIN is incorrect." });
    }

    const next = hashPin(parsed.data.pin);
    const { error } = await services.db
      .from("admin_nfc_config")
      .upsert({ owner_id: services.ownerId, pin_hash: next.hash, pin_salt: next.salt, updated_at: new Date().toISOString() });

    if (error) {
      const missingSchema = error.code === "PGRST205" || error.code === "42P01";
      return void res.status(missingSchema ? 503 : 500).json({
        error: missingSchema ? "NFC security is not set up on the database yet." : "Could not save Admin NFC PIN.",
      });
    }

    await logNfcEvent(services.db, services.ownerId, "pin_updated", { updated: Boolean(cfg?.pin_hash) });
    await recordActivity(services.db, {
      actor: actorFrom(req, res, services.ownerId, "owner"),
      category: "security",
      action: cfg?.pin_hash ? "pin_updated" : "pin_set",
      targetType: "nfc_config",
      targetId: services.ownerId,
      targetName: "Admin Step-Up PIN",
      summary: cfg?.pin_hash ? "Updated Admin NFC Step-Up PIN" : "Configured Admin NFC Step-Up PIN",
    });
    res.json({ ok: true });
  });

  app.post("/api/admin/nfc/enroll", async (req: Request, res: Response) => {
    if (!services) return void res.status(503).json({ error: "API unavailable." });
    const parsed = enrollBody.safeParse(req.body);
    if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues[0]?.message || "Invalid enrollment request." });

    const { data: cfg } = await services.db
      .from("admin_nfc_config")
      .select("pin_hash, pin_salt")
      .eq("owner_id", services.ownerId)
      .maybeSingle();

    if (!verifyPinHash(parsed.data.pin, cfg?.pin_salt, cfg?.pin_hash)) {
      return void res.status(401).json({ error: "Enter your configured Admin NFC PIN first." });
    }

    const secret = makeSecret();
    const { data, error } = await services.db
      .from("admin_nfc_credentials")
      .insert({
        owner_id: services.ownerId,
        label: parsed.data.label,
        secret_hash: secret.secretHash,
        active: false,
      })
      .select("id")
      .single();

    if (error || !data) {
      const missingSchema = error?.code === "PGRST205" || error?.code === "42P01";
      return void res.status(missingSchema ? 503 : 500).json({
        error: missingSchema ? "NFC security is not set up on the database yet." : "Could not start card enrollment.",
      });
    }
    res.status(201).json({ credentialId: data.id, payload: secret.payload(data.id) });
  });

  app.post("/api/admin/nfc/enroll/:id/confirm", async (req: Request, res: Response) => {
    if (!services) return void res.status(503).json({ error: "API unavailable." });
    const id = z.uuid().safeParse(req.params.id);
    if (!id.success) return void res.status(400).json({ error: "Invalid credential ID." });

    const uid = typeof req.body?.uid === "string" ? req.body.uid.trim().toLowerCase() : "";
    const { data: cred, error } = await services.db
      .from("admin_nfc_credentials")
      .update({
        active: true,
        revoked_at: null,
        ...(uid ? { uid_hash: sha256(uid) } : {}),
      })
      .eq("id", id.data)
      .eq("owner_id", services.ownerId)
      .is("revoked_at", null)
      .select("id, label")
      .single();

    if (error || !cred) return void res.status(404).json({ error: "Pending card enrollment not found." });

    await logNfcEvent(services.db, services.ownerId, "enrolled", { label: cred.label, hasUid: Boolean(uid) }, cred.id);
    await recordActivity(services.db, {
      actor: actorFrom(req, res, services.ownerId, "owner"),
      category: "security",
      action: "nfc_enrolled",
      targetType: "nfc_card",
      targetId: cred.id,
      targetName: cred.label,
      summary: `Enrolled NTAG215 security card "${cred.label}"`,
    });
    res.json({ ok: true, id: cred.id });
  });

  app.delete("/api/admin/nfc/credentials/:id", async (req: Request, res: Response) => {
    if (!services) return void res.status(503).json({ error: "API unavailable." });
    const id = z.uuid().safeParse(req.params.id);
    if (!id.success) return void res.status(400).json({ error: "Invalid credential ID." });

    const nowIso = new Date().toISOString();
    const { data: cred, error } = await services.db
      .from("admin_nfc_credentials")
      .update({ active: false, revoked_at: nowIso })
      .eq("id", id.data)
      .eq("owner_id", services.ownerId)
      .select("id, label")
      .maybeSingle();

    if (error || !cred) return void res.status(404).json({ error: "Security card not found." });

    await Promise.all([
      services.db.from("admin_nfc_sessions").update({ revoked_at: nowIso }).eq("credential_id", cred.id).eq("owner_id", services.ownerId).is("revoked_at", null),
      logNfcEvent(services.db, services.ownerId, "revoked", { label: cred.label }, cred.id),
      recordActivity(services.db, {
        actor: actorFrom(req, res, services.ownerId, "owner"),
        category: "security",
        action: "nfc_revoked",
        targetType: "nfc_card",
        targetId: cred.id,
        targetName: cred.label,
        summary: `Revoked NTAG215 security card "${cred.label}"`,
      }),
    ]);
    res.json({ ok: true });
  });

  app.post("/api/admin/nfc/logout", async (req: Request, res: Response) => {
    if (!services) return void res.status(503).json({ error: "API unavailable." });
    const raw = req.headers["x-admin-nfc"];
    const token = typeof raw === "string" ? raw.trim() : "";
    if (token) {
      await services.db
        .from("admin_nfc_sessions")
        .update({ revoked_at: new Date().toISOString() })
        .eq("token_hash", sha256(token))
        .eq("owner_id", services.ownerId)
        .is("revoked_at", null);

      await recordActivity(services.db, {
        actor: actorFrom(req, res, services.ownerId, "owner-nfc"),
        category: "security",
        action: "nfc_logout",
        targetType: "nfc_session",
        summary: "Ended NFC hardware admin session",
      });
    }
    res.json({ ok: true });
  });
}
