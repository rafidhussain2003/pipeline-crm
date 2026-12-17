import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import type { roleEnum } from "@/db/schema";

// Validated once, at module load (i.e. app startup — this module is
// imported before any request is handled). Returning a plain `string`
// here (not narrowing `process.env.X` in place) is deliberate: TypeScript
// does not carry an `if (!x) throw` guard's narrowing into functions
// declared later in the same module, so `JWT_SECRET` would still be typed
// `string | undefined` at every call site below without this — forcing
// either an `as string` cast or a `!` assertion at each use. Giving this
// function an explicit `string` return type fixes that everywhere at once,
// with no cast needed anywhere.
function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    // Fail loudly instead of silently signing sessions with a known,
    // publicly-visible fallback secret. render.yaml always sets this via
    // generateValue: true, so this should never trigger in the deployed app.
    throw new Error(`${name} environment variable must be set.`);
  }
  return value;
}

const JWT_SECRET = requireEnv("JWT_SECRET");
const COOKIE_NAME = "crm_session";
const REFRESH_COOKIE_NAME = "crm_refresh";

// Derived from the schema's role enum (not hardcoded here a second time) —
// adding a role only ever means updating schema.ts, not hunting down every
// place a role union type was independently retyped.
export type SessionPayload = {
  userId: string;
  companyId: string | null;
  role: (typeof roleEnum.enumValues)[number];
  email: string;
  // Enterprise single-device security: the login session this JWT belongs
  // to. getSession() only honors the token when this matches the user row's
  // current_session_id (see lib/auth/session-registry.ts). Optional because
  // tokens issued before the rollout carry no claim — they're honored only
  // until the user's next login stamps a real id.
  sessionId?: string;
  // Whether the login chose "Remember Me" (6 months) vs the default (7 days). Carried
  // ON the token so EVERY re-issue of the session cookie (a refresh, an email
  // or password change) keeps the same horizon instead of silently reverting
  // to 7 days — the root cause of a "30-day" session quietly becoming a
  // shorter one that then expires while the user is away. Optional/absent =
  // the default 7-day horizon (pre-rollout tokens and non-remember logins).
  rememberMe?: boolean;
};

export async function hashPassword(password: string) {
  return bcrypt.hash(password, 10);
}

export async function verifyPassword(password: string, hash: string) {
  return bcrypt.compare(password, hash);
}

import { DEFAULT_SESSION_DAYS, REMEMBER_ME_SESSION_DAYS } from "@/lib/auth/session-window";

// The single source of truth for a session's length. An explicit override wins
// (the login route passes it); otherwise it's derived from the token's own
// rememberMe claim. This is what keeps the JWT `exp`, the cookie lifetime, and
// every re-issue consistent — they all flow through here, so none of them can
// drift apart (e.g. a 6-month cookie wrapping a 7-day token).
function sessionDaysFor(payload: SessionPayload, override?: number): number {
  if (override !== undefined) return override;
  return payload.rememberMe ? REMEMBER_ME_SESSION_DAYS : DEFAULT_SESSION_DAYS;
}

export function signSession(payload: SessionPayload, maxAgeDays?: number) {
  const days = sessionDaysFor(payload, maxAgeDays);
  return jwt.sign(payload, JWT_SECRET, { expiresIn: `${days}d` as jwt.SignOptions["expiresIn"] });
}

export function verifySession(token: string): SessionPayload | null {
  try {
    return jwt.verify(token, JWT_SECRET) as SessionPayload;
  } catch {
    return null;
  }
}

export async function getSession(): Promise<SessionPayload | null> {
  const store = await cookies();
  const token = store.get(COOKIE_NAME)?.value;
  if (!token) return null;
  const payload = verifySession(token);
  if (!payload) return null;
  // Single-device enforcement: a cryptographically valid JWT from a session
  // that has since been replaced (new login elsewhere, forced logout) is
  // treated exactly like no session at all. Cached, ~one SELECT per user per
  // 15s — see lib/auth/session-registry.ts. Imported lazily so modules that
  // only need verifySession/signSession (e.g. the edge-adjacent proxy) don't
  // drag the DB client in through this file.
  const { isSessionCurrent } = await import("@/lib/auth/session-registry");
  if (!(await isSessionCurrent(payload.userId, payload.sessionId))) return null;
  return payload;
}

// The `const session = await getSession(); if (!session || !session.companyId)
// return NextResponse.json({ error: "Unauthorized" }, { status: 401 });`
// pattern is repeated near-identically across most API routes. This
// extracts it — the caller still does its own `if (!ok) return response;`,
// so control flow at each call site stays explicit and unchanged.
export type CompanySession = SessionPayload & { companyId: string };

export async function requireCompanySession(): Promise<
  { ok: true; session: CompanySession } | { ok: false; response: NextResponse }
> {
  const session = await getSession();
  if (!session || !session.companyId) {
    return { ok: false, response: NextResponse.json({ error: "Unauthorized" }, { status: 401 }) };
  }
  return { ok: true, session: session as CompanySession };
}

// Guard for platform-owner-only routes (the Platform Owner Mailbox).
// super_admin has companyId = null, so requireCompanySession() would reject
// them — this is the counterpart that requires exactly super_admin and
// nobody else (no company admin can ever reach a route behind this).
export async function requireSuperAdmin(): Promise<
  { ok: true; session: SessionPayload } | { ok: false; response: NextResponse }
> {
  const session = await getSession();
  if (!session || session.role !== "super_admin") {
    return { ok: false, response: NextResponse.json({ error: "Forbidden" }, { status: 403 }) };
  }
  return { ok: true, session };
}

export async function setSessionCookie(payload: SessionPayload, maxAgeDays?: number) {
  const days = sessionDaysFor(payload, maxAgeDays);
  const maxAgeSeconds = 60 * 60 * 24 * days;
  const store = await cookies();
  store.set(COOKIE_NAME, signSession(payload, days), {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    // BOTH attributes, deliberately: `maxAge` (relative) and an explicit
    // absolute `expires`. Either one alone makes a *persistent* cookie (not a
    // session cookie that dies when the browser fully closes), but setting the
    // absolute date too makes the persistence unmistakable to every browser
    // and intermediary, and matches the app's other auth cookies (refresh,
    // device-trust) which already use `expires`. The JWT `exp` above uses the
    // SAME `days`, so cookie and token always expire together.
    maxAge: maxAgeSeconds,
    expires: new Date(Date.now() + maxAgeSeconds * 1000),
  });
}

// Exported so routes accepting a "remember me" option can opt into it
// without hardcoding the number themselves.
export { REMEMBER_ME_SESSION_DAYS };

export async function clearSessionCookie() {
  const store = await cookies();
  store.delete(COOKIE_NAME);
}

// --- Refresh token cookie (separate, DB-backed, revocable) ---
// The access token above is a self-contained JWT (fast to verify, no DB hit
// on every request). The refresh token is an opaque random value checked
// against the `refresh_tokens` table (see lib/refresh-tokens.ts), so it can
// be revoked (logout, "sign out all devices", admin-forced logout) in a way
// a stateless JWT alone never can. See /api/auth/refresh.
export async function setRefreshCookie(rawToken: string, expiresAt: Date) {
  const store = await cookies();
  store.set(REFRESH_COOKIE_NAME, rawToken, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/api/auth",
    expires: expiresAt,
  });
}

export async function getRefreshCookie() {
  const store = await cookies();
  return store.get(REFRESH_COOKIE_NAME)?.value || null;
}

export async function clearRefreshCookie() {
  const store = await cookies();
  store.delete(REFRESH_COOKIE_NAME);
}

export const COOKIE_KEY = COOKIE_NAME;
export const REFRESH_COOKIE_KEY = REFRESH_COOKIE_NAME;

// Generic short-lived signed token helpers, used for the Facebook OAuth
// `state` param and for temporarily holding fetched page tokens between the
// OAuth callback and the user picking which pages to connect.
export function signShortLived(payload: object, expiresIn: string = "10m") {
  return jwt.sign(payload, JWT_SECRET, { expiresIn: expiresIn as jwt.SignOptions["expiresIn"] });
}

export function verifyShortLived<T>(token: string): T | null {
  try {
    return jwt.verify(token, JWT_SECRET) as T;
  } catch {
    return null;
  }
}

// --- PIN unlock cookie (Sales Ledger V2) ---
// A SEPARATE, short-lived cookie that represents "this session has passed the
// 4-digit PIN recently". Kept apart from crm_session on purpose: the session
// (and Remember-Me's 6-month horizon) is never touched by the PIN, and the
// unlock can slide/expire on its own ~1h inactivity window. The token is bound
// to { user, session } so a rotated session invalidates it (fresh login → PIN).
const PIN_UNLOCK_COOKIE_NAME = "crm_pin_unlock";
export const PIN_UNLOCK_TTL_SEC = 60 * 60; // 1 hour (slid forward on activity)

export async function setPinUnlockCookie(userId: string, sessionId: string | undefined) {
  const store = await cookies();
  const token = signShortLived({ u: userId, s: sessionId ?? null, k: "pin" }, `${PIN_UNLOCK_TTL_SEC}s`);
  store.set(PIN_UNLOCK_COOKIE_NAME, token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: PIN_UNLOCK_TTL_SEC,
    expires: new Date(Date.now() + PIN_UNLOCK_TTL_SEC * 1000),
  });
}

export async function getPinUnlockToken(): Promise<string | null> {
  const store = await cookies();
  return store.get(PIN_UNLOCK_COOKIE_NAME)?.value || null;
}

export async function clearPinUnlockCookie() {
  const store = await cookies();
  store.delete(PIN_UNLOCK_COOKIE_NAME);
}
