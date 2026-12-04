import { NextRequest, NextResponse } from "next/server";
import { verifySession } from "@/lib/auth";
import { getBillingSnapshot, isBillingBlocked } from "@/lib/billing";
import { getPublicAppUrl } from "@/lib/url";
import { featureService, FEATURE_DISABLED_MESSAGE } from "@/lib/features";
import { getEffectiveModuleAccess, type ModuleKey } from "@/lib/module-access";

const COOKIE_NAME = "crm_session";

// Phase 18 Feature Management — the module → URL surface map, enforced at
// this same single chokepoint the billing gate already established (see its
// comment below for why: ~60 routes, one check). A company with a module
// disabled gets 403 "Feature Not Enabled" on its APIs and a redirect off its
// pages, so the module simply doesn't exist for them. Matching is on the
// PATH; the entitlement comes from featureService (cached, 60s TTL in this
// module graph) — rules are checked first so non-gated paths (the vast
// majority) never resolve features at all.
//
// Adding a future module's protection = one entry here (or requireFeature()
// inside its routes — same service either way).
const FEATURE_RULES: { feature: string; match: (p: string) => boolean }[] = [
  // Finance (Phase 19) — the whole bounded context behind one rule. Note the
  // trailing slash / exact match so the public form path "/f/…" never collides.
  { feature: "finance", match: (p) => p === "/finance" || p.startsWith("/finance/") || p.startsWith("/api/finance") },
  // Sales Ledger — optional module. When the company's feature is off, the page
  // redirects home and every /api/sales endpoint returns "feature disabled".
  { feature: "sales_ledger", match: (p) => p === "/sales" || p.startsWith("/sales/") || p.startsWith("/api/sales") },
  // Attendance (Phase 20) — same shape.
  { feature: "attendance", match: (p) => p === "/attendance" || p.startsWith("/attendance/") || p.startsWith("/api/attendance") },
  // Payroll (Phase 21) — same shape.
  { feature: "payroll", match: (p) => p === "/payroll" || p.startsWith("/payroll/") || p.startsWith("/api/payroll") },
  // HR Core (Phase 22) — same shape.
  { feature: "hr", match: (p) => p === "/hr" || p.startsWith("/hr/") || p.startsWith("/api/hr") },
  // Workflow Automation (Phase 23) — UI under /automation, API under
  // /api/automation. The whole bounded context behind one rule.
  //
  // The trailing slash on "/api/automation/" is load-bearing: a bare
  // startsWith("/api/automation") ALSO swallows "/api/automation-settings",
  // which belongs to ai_assignment two rules below. Because find() takes the
  // first match and workflow defaults to OFF, that made the AI Assignment
  // page 403 on its own settings API and hang on "Loading…" forever.
  {
    feature: "workflow",
    match: (p) =>
      p === "/automation" ||
      p.startsWith("/automation/") ||
      p === "/api/automation" ||
      p.startsWith("/api/automation/"),
  },
  // Order matters: the progressive sub-path must match before ai_assignment.
  { feature: "progressive_lead_release", match: (p) => p.startsWith("/api/automation-settings/progressive") },
  { feature: "ai_assignment", match: (p) => p.startsWith("/api/automation-settings") || p.startsWith("/settings/automation") },
  { feature: "callback_engine", match: (p) => p.startsWith("/api/callbacks") || p.startsWith("/callbacks") },
  { feature: "operations_center", match: (p) => p.startsWith("/api/operations") || p.startsWith("/operations") },
  { feature: "website_forms", match: (p) => p.startsWith("/api/website") || p.startsWith("/settings/website-forms") },
  { feature: "historical_imports", match: (p) => p.startsWith("/api/lead-sources/") && p.includes("/import") },
  {
    feature: "meta_integration",
    match: (p) =>
      p.startsWith("/api/capi") ||
      p.startsWith("/api/oauth/facebook") ||
      p.startsWith("/api/lead-sources/facebook") ||
      p.startsWith("/api/lead-sources/accounts") ||
      p.startsWith("/settings/connector") ||
      p.startsWith("/settings/conversions"),
  },
];

// API routes that must stay reachable no matter what a company's
// subscription status is: auth (login/signup/logout/refresh/change-
// password all live under /api/auth), Stripe/Facebook/generic webhooks
// (server-to-server calls that never carry a crm_session cookie anyway),
// health checks, billing itself (a blocked company must still be able to
// check its status and pay), super-admin (platform-level, not billed),
// and cron (internal jobs authenticated by a header secret, not a
// session cookie).
const BILLING_EXEMPT_API_PREFIXES = [
  "/api/auth/",
  "/api/webhooks/",
  "/api/health",
  "/api/billing/",
  "/api/super-admin/",
  "/api/cron/",
];

export async function proxy(req: NextRequest) {
  const token = req.cookies.get(COOKIE_NAME)?.value;
  const session = token ? verifySession(token) : null;
  const { pathname } = req.nextUrl;

  const isAppRoute =
    pathname === "/notepad" ||
    pathname.startsWith("/notepad/") ||
    pathname === "/my-excel" ||
    pathname.startsWith("/my-excel/") ||
    pathname === "/home" ||
    pathname.startsWith("/home/") ||
    pathname.startsWith("/leads") ||
    pathname.startsWith("/tasks") ||
    pathname.startsWith("/sales") ||
    pathname.startsWith("/settings") ||
    pathname.startsWith("/callbacks") ||
    pathname.startsWith("/operations") ||
    pathname === "/team" ||
    pathname.startsWith("/team/") ||
    pathname === "/subscription" ||
    pathname.startsWith("/subscription/") ||
    pathname === "/finance" ||
    pathname.startsWith("/finance/") ||
    pathname === "/lending" ||
    pathname.startsWith("/lending/") ||
    pathname === "/esign" ||
    pathname.startsWith("/esign/") ||
    pathname === "/attendance" ||
    pathname.startsWith("/attendance/") ||
    pathname === "/payroll" ||
    pathname.startsWith("/payroll/") ||
    pathname === "/hr" ||
    pathname.startsWith("/hr/") ||
    pathname === "/automation" ||
    pathname.startsWith("/automation/");
  const isSuperAdminRoute = pathname.startsWith("/super-admin");
  const isApiRoute = pathname.startsWith("/api/");

  // Built from getPublicAppUrl(), never req.nextUrl.clone() — behind
  // Render's reverse proxy, req.nextUrl reflects an internal service
  // hostname, not the public domain (see lib/url.ts). A redirect built
  // from it sends the browser to an address it can't resolve.
  if ((isAppRoute || isSuperAdminRoute) && !session) {
    return NextResponse.redirect(new URL("/login", getPublicAppUrl()));
  }

  if (isSuperAdminRoute && session?.role !== "super_admin") {
    return NextResponse.redirect(new URL("/leads", getPublicAppUrl()));
  }

  // Enterprise Agent Portal — an agent's app surface is Leads, Callbacks and
  // Profile, nothing else. Every management page (settings, operations, team,
  // subscription — and the module dashboards agents hold no permission for)
  // redirects to /leads as if it did not exist. This is the server-side page
  // gate; the APIs behind those pages carry their own permission checks —
  // except the company-wide analytics surface, whose routes are shared by
  // several admin dashboards and are simplest to deny agents here at the
  // same single chokepoint the billing/feature gates already use.
  if (session?.role === "agent") {
    if (pathname.startsWith("/api/analytics")) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }
    const agentBlocked =
      pathname.startsWith("/settings") ||
      pathname.startsWith("/operations") ||
      pathname === "/team" ||
      pathname.startsWith("/team/") ||
      pathname === "/subscription" ||
      pathname.startsWith("/subscription/");
    if (agentBlocked) {
      return NextResponse.redirect(new URL("/leads", getPublicAppUrl()));
    }
  }

  // Finance Employee — a Finance-workspace-only account. Every non-Finance app
  // PAGE redirects to /finance as if it didn't exist (their /profile stays
  // reachable; it's outside this proxy's matcher). API routes are deliberately
  // left to their own guards — /api/finance/* enforces the fine capabilities,
  // and other APIs already 403 a finance_employee — so this never interferes
  // with the data calls the Finance pages make.
  // (Bruno Bank at /lending is the one exception: a finance employee the admin
  // has given access reaches it; the API guard decides per capability.)
  if (session?.role === "finance_employee" && !isApiRoute) {
    if (pathname !== "/finance" && !pathname.startsWith("/finance/") && pathname !== "/lending" && !pathname.startsWith("/lending/")) {
      return NextResponse.redirect(new URL("/finance", getPublicAppUrl()));
    }
  }
  // HR Employee — an HR-workspace-only account, same discipline: every
  // non-HR app PAGE redirects to /hr as if it didn't exist (their /profile
  // stays reachable; it's outside this matcher). APIs enforce their own
  // guards — /api/hr/* grants them hr:view + hr:manage; every other module's
  // API 403s an hr_employee.
  if (session?.role === "hr_employee" && !isApiRoute) {
    if (pathname !== "/hr" && !pathname.startsWith("/hr/")) {
      return NextResponse.redirect(new URL("/hr", getPublicAppUrl()));
    }
  }
  // Backend Agent — a Sales-Ledger-only account, same discipline: every
  // non-Sales app PAGE redirects to /sales (their /profile stays reachable;
  // it's outside this matcher). APIs enforce their own guards — requireSales
  // grants them the master sheet; every other module's API 403s them.
  if (session?.role === "backend_agent" && !isApiRoute) {
    if (pathname !== "/sales" && !pathname.startsWith("/sales/")) {
      return NextResponse.redirect(new URL("/sales", getPublicAppUrl()));
    }
  }

  // Platform infrastructure gate — the Facebook/Meta backend + developer
  // surfaces belong to the Platform Owner, never a tenant company. A tenant's
  // Facebook experience is only the simple onboarding (connect → pick pages/
  // forms → save) on /settings/connector; everything technical is ours:
  //   • Conversions API (pixels, tokens, overrides)  → /api/capi, /settings/conversions
  //   • Website-form secret keys + webhook config     → /api/website, /settings/website-forms
  //   • Developer API keys                            → /api/api-keys
  // Any non-super_admin (admin/manager/distributor/etc.) is blocked here: the
  // config APIs 403, the config PAGES bounce back to the onboarding. super_admin
  // passes. This changes only who can CONFIGURE — the inbound lead webhooks and
  // the CAPI send pipeline are webhook-authenticated, live under other paths,
  // and are untouched, so existing lead imports keep flowing.
  if (session && session.role !== "super_admin") {
    const platformOwnerApi =
      pathname.startsWith("/api/capi") ||
      pathname.startsWith("/api/website") ||
      pathname.startsWith("/api/api-keys");
    if (platformOwnerApi) {
      return NextResponse.json({ error: "This is a platform-owner setting and isn't available on your account." }, { status: 403 });
    }
    const platformOwnerPage =
      pathname === "/settings/conversions" ||
      pathname.startsWith("/settings/conversions/") ||
      pathname === "/settings/website-forms" ||
      pathname.startsWith("/settings/website-forms/");
    if (platformOwnerPage) {
      return NextResponse.redirect(new URL("/settings/connector", getPublicAppUrl()));
    }
  }

  // Subscription gate — the single chokepoint every company-scoped API
  // route passes through, so no individual route (there are ~60 of them)
  // needs its own copy of this check. Only applies to sessions that
  // actually belong to a company (super_admin has companyId = null and is
  // never subject to this) and skips the explicit exemptions above.
  if (
    isApiRoute &&
    session?.companyId &&
    !BILLING_EXEMPT_API_PREFIXES.some((prefix) => pathname.startsWith(prefix))
  ) {
    // Cached 30s (see getBillingSnapshot): this gate used to run a fresh
    // SELECT per request, adding a full DB round trip (~300-400ms in
    // production) to EVERY company API call. The block decision itself is
    // still recomputed against the current clock each request, so
    // time-based expiries (trial/comp) are never delayed by the cache.
    const company = await getBillingSnapshot(session.companyId);

    if (company && isBillingBlocked(company)) {
      return NextResponse.json(
        {
          error: "Your subscription is inactive. Please subscribe to continue using Pipeline CRM.",
          code: "SUBSCRIPTION_REQUIRED",
        },
        { status: 402 }
      );
    }
  }

  // Feature gate (Phase 18) — company sessions only (super_admin has
  // companyId = null and manages features rather than being subject to them;
  // public endpoints carry no session and gate themselves in-route by the
  // form/source's company).
  if (session?.companyId) {
    const rule = FEATURE_RULES.find((r) => r.match(pathname));
    if (rule && !(await featureService.isEnabled(session.companyId, rule.feature))) {
      if (isApiRoute) {
        return NextResponse.json({ error: FEATURE_DISABLED_MESSAGE }, { status: 403 });
      }
      // A page of a module the company doesn't have: send them home as if
      // the page never existed.
      return NextResponse.redirect(new URL("/leads", getPublicAppUrl()));
    }
  }

  // Per-user CRM module access on the CRM DATA apis (leads, tasks, callbacks).
  // The back-office modules (finance/hr/payroll/…) enforce module access inside
  // their own route guards, but the CRM data routes check only session + company
  // — so without this a user whose CRM access is OFF (a finance_employee by
  // default, or anyone an admin explicitly denied) could read customer leads
  // with full PII, tasks and callbacks by calling the API directly, even though
  // every CRM *page* redirects them away. Admins are never module-gated.
  if (
    isApiRoute &&
    session?.companyId &&
    session.role !== "admin" &&
    (pathname.startsWith("/api/leads") ||
      pathname.startsWith("/api/tasks") ||
      pathname.startsWith("/api/callbacks") ||
      pathname.startsWith("/api/analytics"))
  ) {
    const access = await getEffectiveModuleAccess(session.userId, session.role);
    if (!access.crm) {
      return NextResponse.json({ error: "You do not have access to this module." }, { status: 403 });
    }
  }

  // Bruno Bank (/lending) — the admin's private ledger — and Docusign are
  // admin-only on the PAGE surface too (the APIs guard themselves): anyone
  // else is sent to their home. A finance employee may open Bruno Bank; the
  // API 403s them unless the admin granted the capability.
  if (session?.companyId && session.role !== "admin" && !isApiRoute && ((session.role !== "finance_employee" && (pathname === "/lending" || pathname.startsWith("/lending/"))) || pathname === "/esign" || pathname.startsWith("/esign/"))) {
    return NextResponse.redirect(new URL(session.role === "finance_employee" ? "/finance" : "/profile", getPublicAppUrl()));
  }

  // Enterprise Workspaces gate — the admin's per-user module assignment,
  // enforced on the PAGE surface here (each module's API routes enforce it
  // again in their own guards). Admins are never overridden; a denied
  // workspace redirects as if the page never existed. Resolution is the
  // same cached read the guards use (~one SELECT per user per 30s).
  if (session?.companyId && session.role !== "admin" && !isApiRoute) {
    const workspaceRule: { key: ModuleKey; match: boolean }[] = [
      { key: "hr", match: pathname === "/hr" || pathname.startsWith("/hr/") },
      { key: "finance", match: pathname === "/finance" || pathname.startsWith("/finance/") },
      { key: "attendance", match: pathname === "/attendance" || pathname.startsWith("/attendance/") },
      { key: "payroll", match: pathname === "/payroll" || pathname.startsWith("/payroll/") },
      { key: "workflow", match: pathname === "/automation" || pathname.startsWith("/automation/") },
    ];
    const matched = workspaceRule.find((r) => r.match);
    const isCrmPage =
      pathname.startsWith("/leads") || pathname.startsWith("/tasks") || pathname.startsWith("/callbacks");
    if (matched || isCrmPage) {
      const access = await getEffectiveModuleAccess(session.userId, session.role);
      if (matched && !access[matched.key]) {
        return NextResponse.redirect(new URL(access.crm ? "/leads" : "/profile", getPublicAppUrl()));
      }
      if (isCrmPage && !access.crm) {
        // CRM denied: land them on their first allowed workspace instead.
        const home = access.hr ? "/hr" : access.finance ? "/finance" : access.attendance ? "/attendance" : access.payroll ? "/payroll" : "/profile";
        return NextResponse.redirect(new URL(home, getPublicAppUrl()));
      }
    }
  }

  return NextResponse.next();
}

export const config = {
  matcher: [
    "/home/:path*",
    "/leads/:path*",
    "/sales/:path*",
    "/settings/:path*",
    "/callbacks/:path*",
    "/operations/:path*",
    "/finance/:path*",
    "/lending",
    "/lending/:path*",
    "/esign",
    "/esign/:path*",
    "/attendance/:path*",
    "/payroll/:path*",
    "/hr/:path*",
    "/automation/:path*",
    "/tasks/:path*",
    "/team/:path*",
    "/subscription/:path*",
    "/super-admin/:path*",
    "/notepad/:path*",
    "/notepad",
    "/my-excel/:path*",
    "/my-excel",
    "/api/:path*",
  ],
};
