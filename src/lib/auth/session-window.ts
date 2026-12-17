// How long a login lasts — the ONE place the numbers live. Imported by the
// session cookie/JWT (lib/auth.ts), the refresh-token ceiling
// (lib/refresh-tokens.ts) and device trust (lib/auth/device-trust.ts), so the
// three can never drift apart.
//
// Default login: 7 days. "Remember me": 6 full months (183 days) on that
// browser — the agent stays signed in until they sign out themselves, a login
// elsewhere replaces the session (single-device rule), or an administrator
// forces a logout. Kept free of imports so edge/proxy code can read it too.
export const DEFAULT_SESSION_DAYS = 7;
export const REMEMBER_ME_SESSION_DAYS = 183;
export const REMEMBER_ME_LABEL = "6 months";
