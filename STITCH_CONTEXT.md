# STITCH_CONTEXT — oilgate-vacation-rentals

> Auto-discovered product, metric, and governance context for Google Stitch Loop & Oilgate Coding Agents.

## 1. Identity & North Star
- **Source Repo:** `oilgaterealty/oilgate-vacation-rentals` (NEVER edit compiled `*-site` repos)
- **Primary Domain:** `https://vacationrentals.oilgaterealty.com`
- **Fleet Slug / Surface:** `vacation-rentals` / `public-pilot`
- **Primary Owner:** 01 Oilgate Vacation Rentals — Pepper Potts & 08 AI Clients — Pam (Payments Pilot)
- **North Star Metric:** Direct STR booking conversion rate, guest inquiry-to-checkout completion, and stay-tied deposit satisfaction.

## 2. Protected Paths & Guardrails
- `/checkout/*`
- `/booking/*`
- `index.html`
- `DESIGN.md`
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
