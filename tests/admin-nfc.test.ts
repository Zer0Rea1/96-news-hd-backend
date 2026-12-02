import { afterEach, describe, expect, it } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { createApp } from "../src/app.js";

const OWNER_ID = "00000000-0000-4000-8000-000000000001";
const OTHER_USER_ID = "00000000-0000-4000-8000-000000000002";

type Row = Record<string, any>;

function createFakeDb() {
  const tables: Record<string, Row[]> = {
    admin_nfc_config: [],
    admin_nfc_credentials: [],
    admin_nfc_sessions: [],
    admin_nfc_challenges: [],
    admin_nfc_events: [],
    activity_log: [],
    reporters: [],
    news_tags: [],
    membership_roles: [],
  };
  let seq = 1;

  function makeQuery(table: string) {
    const filters: Array<(row: Row) => boolean> = [];
    let orderCols: Array<{ col: string; asc: boolean }> = [];
    let rangeSlice: [number, number] | null = null;
    let limitCount: number | null = null;
    let op: "select" | "insert" | "update" | "upsert" | "delete" = "select";
    let payload: any = null;
    let headOnly = false;
    let singleMode: "none" | "single" | "maybe" = "none";

    const run = (): { data: any; error: any; count: number | null } => {
      const rows = tables[table] ?? [];
      const matches = (row: Row) => filters.every((f) => f(row));

      if (op === "insert") {
        const list = (Array.isArray(payload) ? payload : [payload]).map((item) => ({
          id: item.id ?? (table === "admin_nfc_events" || table === "activity_log" ? seq++ : randomUUID()),
          created_at: item.created_at ?? new Date().toISOString(),
          active: item.active ?? false,
          tap_count: item.tap_count ?? 0,
          ...item,
        }));
        rows.push(...list);
        return { data: singleMode === "single" ? list[0] : list, error: null, count: list.length };
      }

      if (op === "upsert") {
        const item = { ...payload };
        const key = table === "admin_nfc_config" ? "owner_id" : "id";
        const idx = rows.findIndex((r) => r[key] === item[key]);
        if (idx >= 0) rows[idx] = { ...rows[idx], ...item };
        else rows.push({ id: randomUUID(), created_at: new Date().toISOString(), ...item });
        return { data: item, error: null, count: 1 };
      }

      if (op === "update") {
        const updated: Row[] = [];
        for (let i = 0; i < rows.length; i++) {
          if (matches(rows[i]!)) {
            rows[i] = { ...rows[i], ...payload };
            updated.push(rows[i]!);
          }
        }
        if (singleMode === "single" && !updated.length) return { data: null, error: { message: "Not found" }, count: 0 };
        if (singleMode === "maybe" || singleMode === "single") return { data: updated[0] ?? null, error: null, count: updated.length };
        return { data: updated, error: null, count: updated.length };
      }

      if (op === "delete") {
        const removed: Row[] = [];
        const kept: Row[] = [];
        for (const r of rows) {
          if (matches(r)) removed.push(r);
          else kept.push(r);
        }
        tables[table] = kept;
        return { data: removed, error: null, count: removed.length };
      }

      let out = rows.filter(matches).map((r) => ({ ...r }));
      for (const { col, asc } of orderCols) {
        out.sort((a, b) => {
          const av = a[col] ?? "";
          const bv = b[col] ?? "";
          if (av === bv) return 0;
          return (av < bv ? -1 : 1) * (asc ? 1 : -1);
        });
      }
      const total = out.length;
      if (rangeSlice) out = out.slice(rangeSlice[0], rangeSlice[1] + 1);
      else if (limitCount != null) out = out.slice(0, limitCount);
      if (headOnly) return { data: null, error: null, count: total };
      if (singleMode === "single") return out[0] ? { data: out[0], error: null, count: total } : { data: null, error: { message: "Not found" }, count: 0 };
      if (singleMode === "maybe") return { data: out[0] ?? null, error: null, count: total };
      return { data: out, error: null, count: total };
    };

    const builder: any = {
      select(_cols?: string, opts?: { count?: string; head?: boolean }) {
        if (opts?.head) headOnly = true;
        return builder;
      },
      insert(val: any) { op = "insert"; payload = val; return builder; },
      upsert(val: any) { op = "upsert"; payload = val; return builder; },
      update(val: any) { op = "update"; payload = val; return builder; },
      delete() { op = "delete"; return builder; },
      eq(col: string, val: any) { filters.push((r) => r[col] === val); return builder; },
      neq(col: string, val: any) { filters.push((r) => r[col] !== val); return builder; },
      is(col: string, val: any) { filters.push((r) => (r[col] ?? null) === val); return builder; },
      in(col: string, vals: any[]) { filters.push((r) => vals.includes(r[col])); return builder; },
      order(col: string, opts?: { ascending?: boolean }) { orderCols.push({ col, asc: opts?.ascending !== false }); return builder; },
      range(from: number, to: number) { rangeSlice = [from, to]; return builder; },
      limit(n: number) { limitCount = n; return builder; },
      single() { singleMode = "single"; return Promise.resolve(run()); },
      maybeSingle() { singleMode = "maybe"; return Promise.resolve(run()); },
      then(resolve: any, reject?: any) { return Promise.resolve(run()).then(resolve, reject); },
    };
    return builder;
  }

  const db = {
    auth: {
      async getUser(token: string) {
        if (token === "owner-jwt") return { data: { user: { id: OWNER_ID, email: "owner@96newshd.com" } }, error: null };
        if (token === "member-jwt") return { data: { user: { id: OTHER_USER_ID, email: "user@example.com" } }, error: null };
        return { data: { user: null }, error: { message: "Invalid token" } };
      },
      admin: {
        async deleteUser() { return { data: {}, error: null }; },
      },
    },
    from(table: string) { return makeQuery(table); },
    async rpc(fn: string, args: Record<string, any>) {
      if (fn === "save_membership_payment_settings") return { data: { ...args.p_input, version: 2 }, error: null };
      if (fn === "mutate_news_post") return { data: { id: args.p_id, ...args.p_input, version: 1 }, error: null };
      if (fn === "review_membership_application") return { data: { id: args.p_id, status: args.p_input.decision === "approve" ? "approved" : "rejected", details: { name: "Ali Raza" } }, error: null };
      return { data: null, error: null };
    },
  } as unknown as SupabaseClient;

  return { db, tables };
}

function listen(db: SupabaseClient) {
  const app = createApp({
    db,
    ownerId: OWNER_ID,
    nfcAuth: true,
    cloudName: "demo",
    upload: async () => "https://res.cloudinary.com/demo/image/upload/v1/96news/reporters/test.webp",
    uploadNews: async () => "https://res.cloudinary.com/demo/image/upload/v1/96news/posts/test.webp",
    cleanupPhotos: async () => ({ deleted: 2, failed: 0 }),
  });
  return new Promise<{ url: string; close: () => Promise<void> }>((resolve) => {
    const server = app.listen(0, "127.0.0.1", () => {
      const addr = server.address() as { port: number };
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}

describe("admin NFC optional auth & unified activity log", () => {
  let close: (() => Promise<void>) | undefined;
  afterEach(async () => { await close?.(); close = undefined; });

  it("keeps Supabase owner login unlocked without NFC and supports passwordless NTAG215 enrollment, rotation, clone detection, and desktop bridge", async () => {
    const { db } = createFakeDb();
    const server = await listen(db);
    close = server.close;

    // 1. Supabase JWT signs straight in without any NFC card configured
    const supaSession = await fetch(`${server.url}/api/admin/session`, {
      headers: { Authorization: "Bearer owner-jwt" },
    });
    expect(supaSession.status).toBe(200);
    expect(await supaSession.json()).toMatchObject({ owner: true, authMethod: "supabase", nfcConfigured: false });

    // Non-owner JWT is still rejected
    const nonOwner = await fetch(`${server.url}/api/admin/session`, {
      headers: { Authorization: "Bearer member-jwt" },
    });
    expect(nonOwner.status).toBe(403);

    // 2. Owner sets PIN & enrolls NTAG215 card
    expect((await fetch(`${server.url}/api/admin/nfc/pin`, {
      method: "POST",
      headers: { Authorization: "Bearer owner-jwt", "Content-Type": "application/json" },
      body: JSON.stringify({ pin: "246810" }),
    })).status).toBe(200);

    const enrollRes = await fetch(`${server.url}/api/admin/nfc/enroll`, {
      method: "POST",
      headers: { Authorization: "Bearer owner-jwt", "Content-Type": "application/json" },
      body: JSON.stringify({ label: "Editor Key", pin: "246810" }),
    });
    expect(enrollRes.status).toBe(201);
    const enrolled = await enrollRes.json() as { credentialId: string; payload: string };
    expect(enrolled.payload.startsWith(`96hd-nfc:v1:${enrolled.credentialId}.`)).toBe(true);

    expect((await fetch(`${server.url}/api/admin/nfc/enroll/${enrolled.credentialId}/confirm`, {
      method: "POST",
      headers: { Authorization: "Bearer owner-jwt", "Content-Type": "application/json" },
      body: JSON.stringify({ uid: "04:AA:BB:CC:DD:EE:FF" }),
    })).status).toBe(200);

    // 3. Direct passwordless login with NTAG215 payload + PIN (no Bearer token!)
    const badPin = await fetch(`${server.url}/api/auth/admin-nfc/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ payload: enrolled.payload, pin: "000000" }),
    });
    expect(badPin.status).toBe(401);

    const loginRes = await fetch(`${server.url}/api/auth/admin-nfc/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ payload: enrolled.payload, pin: "246810", uid: "04:aa:bb:cc:dd:ee:ff" }),
    });
    expect(loginRes.status).toBe(200);
    const login = await loginRes.json() as { token: string; credentialId: string; nextPayload: string };
    expect(login.token.length).toBeGreaterThan(20);
    expect(login.nextPayload).not.toBe(enrolled.payload);

    // Confirm rotation with the new payload
    expect((await fetch(`${server.url}/api/auth/admin-nfc/rotate-confirm`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ credentialId: enrolled.credentialId, payload: login.nextPayload }),
    })).status).toBe(200);

    // Access admin endpoint purely with X-Admin-Nfc
    const nfcSession = await fetch(`${server.url}/api/admin/session`, {
      headers: { "X-Admin-Nfc": login.token },
    });
    expect(nfcSession.status).toBe(200);
    expect(await nfcSession.json()).toMatchObject({ owner: true, authMethod: "nfc", hasPin: true, credentialCount: 1, nfcConfigured: true });

    // 4. Desktop PKCE QR bridge challenge -> claim pending -> phone approve with rotated payload -> claim token
    const verifier = "pkce-verifier-secret-at-least-24-chars";
    const verifierHash = createHash("sha256").update(verifier).digest("hex");
    const challengeRes = await fetch(`${server.url}/api/auth/admin-nfc/desktop-challenge`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ verifierHash }),
    });
    expect(challengeRes.status).toBe(201);
    const { challengeId } = await challengeRes.json() as { challengeId: string };

    const pendingClaim = await fetch(`${server.url}/api/auth/admin-nfc/desktop-challenge/${challengeId}/claim`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ verifier }),
    });
    expect(pendingClaim.status).toBe(409);

    const approveRes = await fetch(`${server.url}/api/auth/admin-nfc/desktop-challenge/${challengeId}/approve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ payload: login.nextPayload, pin: "246810" }),
    });
    expect(approveRes.status).toBe(200);
    const approved = await approveRes.json() as { credentialId: string; nextPayload: string };
    expect((await fetch(`${server.url}/api/auth/admin-nfc/rotate-confirm`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ credentialId: approved.credentialId, payload: approved.nextPayload }),
    })).status).toBe(200);

    const claimed = await fetch(`${server.url}/api/auth/admin-nfc/desktop-challenge/${challengeId}/claim`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ verifier }),
    });
    expect(claimed.status).toBe(200);
    const desktopSession = await claimed.json() as { token: string };
    expect(desktopSession.token.length).toBeGreaterThan(20);

    // 5. Replaying retired previous secret triggers CLONE_DETECTED and invalidates card sessions
    const cloneReplay = await fetch(`${server.url}/api/auth/admin-nfc/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ payload: login.nextPayload, pin: "246810" }),
    });
    expect(cloneReplay.status).toBe(403);
    expect(await cloneReplay.json()).toMatchObject({ code: "CLONE_DETECTED" });

    const revokedSessionCheck = await fetch(`${server.url}/api/admin/session`, {
      headers: { "X-Admin-Nfc": desktopSession.token },
    });
    expect(revokedSessionCheck.status).toBe(401);
  });

  it("records and filters unified activity logs across tags, payments, accounts, photos, and security", async () => {
    const { db } = createFakeDb();
    const server = await listen(db);
    close = server.close;

    const authHeaders = { Authorization: "Bearer owner-jwt", "Content-Type": "application/json" };

    expect((await fetch(`${server.url}/api/admin/news/tags`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ name: "Lahore", slug: "lahore" }),
    })).status).toBe(201);

    expect((await fetch(`${server.url}/api/admin/membership/payment-settings`, {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify({
        enabled: true,
        version: 1,
        instructions: "Send receipt screenshot",
        card_renewal_fee: 400,
        accounts: [{ name: "JazzCash", title: "96 News HD", number: "03001234567" }],
      }),
    })).status).toBe(200);

    expect((await fetch(`${server.url}/api/admin/photos/cleanup`, {
      method: "POST",
      headers: { Authorization: "Bearer owner-jwt" },
    })).status).toBe(200);

    expect((await fetch(`${server.url}/api/admin/accounts/${OTHER_USER_ID}`, {
      method: "DELETE",
      headers: { Authorization: "Bearer owner-jwt" },
    })).status).toBe(204);

    const allRes = await fetch(`${server.url}/api/admin/activity?page=1`, {
      headers: { Authorization: "Bearer owner-jwt" },
    });
    expect(allRes.status).toBe(200);
    const allBody = await allRes.json() as { activities: any[]; total: number };
    expect(allBody.total).toBe(4);
    expect(allBody.activities.map((a) => a.category)).toEqual(["accounts", "photos", "payments", "tags"]);

    const paymentsOnly = await fetch(`${server.url}/api/admin/activity?page=1&category=payments`, {
      headers: { Authorization: "Bearer owner-jwt" },
    });
    expect(paymentsOnly.status).toBe(200);
    const paymentsBody = await paymentsOnly.json() as { activities: any[]; total: number };
    expect(paymentsBody.total).toBe(1);
    expect(paymentsBody.activities[0].summary).toContain("Updated payment settings");

    const lanCors = await fetch(`${server.url}/api/health`, {
      headers: { Origin: "http://10.128.164.100:5174" },
    });
    expect(lanCors.status).toBe(200);
    expect(lanCors.headers.get("access-control-allow-origin")).toBe("http://10.128.164.100:5174");
  });
});
