# STITCH_CONTEXT — oilgate-vacation-rentals

> Auto-discovered product, metric, and governance context for Google Stitch Loop & Oilgate Coding Agents.

## 1. Identity & North Star
- **Source Repo:** `oilgaterealty/oilgate-vacation-rentals` (NEVER edit compiled `*-site` repos)
- **Primary Domain:** `https://vacationrentals.oilgaterealty.com`
- **Fleet Slug / Surface:** `vacation-rentals` / `public-pilot`
- **Primary Owner:** 01 Oilgate Vacation Rentals — Pepper Potts & 08 AI Clients — Pam (Payments Pilot)
- **North Star Metric:** Direct STR booking conversion rate, guest inquiry-to-checkout completion, and stay-tied deposit satisfaction.

## 2. Protected Paths & Guardrails
- **Enforced by `.github/workflows/stitch-loop-path-guard.yml`** (`pull_request_target`, `main`'s copy always runs; applies to **all** PRs including `@oilgaterealty`; inspects both `filename` and `previous_filename`; fails, marks `needs-lavante-yes` and leaves open any PR touching protected paths unless human `@oilgaterealty` directly adds `owner-approved-protected-path` with `performed_via_github_app === null`; API errors, empty diffs, and >=3000 files fail closed).
- **Protected paths in this repo:**
  - **Booking, checkout, pricing & payments:** `direct/*` (`direct/checkout.html`, `direct/index.html`), `/checkout/*`, `/booking/*`, `payments/*`, `lodgify-widget.html`, `lodgify-widget.js`, `v5-preview/assets/pepper-booking.js`, `data/prices.json`, `tests/money-hardening.test.mjs`, `tests/universal-payments.test.mjs`
  - **Guest accounts & identity:** `account.html`, `assets/account.*`, `v5-preview/assets/og-account.*`
  - **Database, migrations & Edge Functions:** `supabase/*` (all Edge Functions including Stripe/Didit webhooks, refunds, guest accounts, and all SQL migrations)
  - **Hosting, shell, telemetry & governance:** `CNAME`, `index.html`, `oilgate-telemetry.js`, `.github/*`, `DESIGN.md`, `STITCH_CONTEXT.md`
- **Strictly $0 Infrastructure:** Use existing Hub Supabase (`qapbcjvcslablonfpuyd`). Zero paid add-ons, zero placeholder keys or fake Measurement IDs.
- **Universal UI Law v4/v5:** Every Visual Artifact, Stitch card, and UI patch MUST obey `DESIGN.md` at repo root (clean dark/light contrast, zero bulky floating pills, inconspicuous controls, authentic Oilgate branding).

## 3. Live Telemetry, Feedback & MCP Context
- **Telemetry Beacon:** `oilgate-telemetry.js` posts lightweight page-view & funnel events to Hub Supabase `public.telemetry_events` (auto-tagging `is_internal` on admin/ops routes for Vision's security anomaly tripwire).
- **Support/Feedback Modal:** Tiny inconspicuous Vision-owned trigger submits `bug`, `dial_in`, `support`, and `security` reports directly to Hub Supabase `public.support_feedback`.
- **Optional Free Analytics Hooks:** `data-ga4` (`G-2VBHL8GZCS`) and `data-cf-token` (silently no-ops until real Cloudflare Web Analytics token is configured).
- **Live MCP Context Layer:** `GET /v1/stitch-context` on `oilgate-mcp` exposes live `telemetry_events`, `support_feedback`, Vision internal-traffic anomaly summaries, and the 7-section owner map.

## 4. 7-Section Stitch Loop Ownership Map
| Section | Owner | Responsibility |
|---|---|---|
| 07 Oilgate AI | Senku | Core Stitch Loop orchestration, MCP context & AI fleet |
| 27 Systems & Infrastructure | Cyborg | Cloudflare, CI/CD, $0 infra & repo pipelines |
| 28 Security | Vision | Internal-traffic anomaly tripwire, RLS integrity & feedback triage |
| 13 Design | Momo | `DESIGN.md` Universal UI Law v4/v5 & Visual Artifacts review |
| 31 Marketing | Mr. Beast | Funnel conversion, GA4 & acquisition experiments |
| 08 AI Clients | Pam | Client Hub & Universal Payments pilot |
| 01 Oilgate Vacation Rentals | Pepper Potts | STR direct-booking pilot & guest experience |
