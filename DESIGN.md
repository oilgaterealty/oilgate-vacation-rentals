# Oilgate Vacation Rentals — Semantic Design System

Derived from `v5-preview/assets/v5.css`, `index.html`, and `direct/index.html` (`vacationrentals.oilgaterealty.com`).

## 1. Visual Theme & Atmosphere
Quiet hospitality and confident regional pride: sunlit Akron ivory stone paired with deep maritime navy and crisp warm-gold brass accents. Surfaces feel grounded and editorial rather than crowded, balancing photographic warmth with legible, high-contrast reservation and checkout controls. Generous breathing room separates booking actions, stay comparisons, and house terms.

## 2. Color Palette & Roles
- **Warm Ivory Canvas (`#f7f4ee` / `--stone-light`):** Primary page canvas across light bands and checkout backgrounds.
- **Limestone Alt (`#f2eee7` / `--stone`):** Secondary surface for photo tracks, interactive option hover states, and summary breakdowns.
- **Deep Maritime Navy (`#012342` / `--navy`):** Primary brand ink on light surfaces, dark hero overlays, active button text, and primary structural accents.
- **Midnight Navy (`#00172d` / `--navy-deep`):** Deepest shadow anchor for dark gradients and footer backdrops.
- **Luminous Gold (`#FEA802` / `--gold`):** Primary reserve/pay button fill, active focus ring (`3px solid #FEA802`), header location wordmark, and active option highlights.
- **Warm Gold Hover (`#ffbe3b` / `--gold-soft`):** Interactive hover state for primary gold buttons.
- **Charcoal Ink (`#17202b` / `--ink`):** Primary body copy on white and ivory surfaces (contrast > 13:1 on `#f7f4ee`).
- **Slate Muted (`#535c67` / `--muted`):** Secondary captions, field metadata, and helper copy (contrast > 5.5:1 on `#ffffff` and `#f7f4ee`).
- **Warm Hairline (`#ddd6ca` / `--line`):** Card and input borders on light surfaces.
- **Glass Dark Surface (`rgba(1, 28, 54, 0.72)`):** Translucent hero booking bar backdrop with `backdrop-filter: blur(16px) saturate(125%)`.
- **Feedback States:** Success emerald (`#0f6b47` on `#eef8f3`), warning amber (`#8a5300` on `#fff7e6`), error crimson (`#b42318` on `#fef3f2`) with full borders for unmistakable clarity.

## 3. Typography Rules
- **Display Voice (`'Bebas Neue', Impact, sans-serif` / `--display`):** All-caps architectural header (`Akron, Ohio`) and compact section sub-headings (`0.16em–0.22em` tracking).
- **Editorial Serif (`'Cormorant Garamond', Georgia, serif` / `--serif`):** Hero titles and section headlines (`clamp(28px, 3.6vw, 44px)`, weight 500–600, balanced line breaks).
- **UI & Body Sans (`'Inter', system-ui, -apple-system, sans-serif` / `--sans`):** Body copy at `16px` (`line-height: 1.65`), form inputs at `14.5px–16px`, tabular numerals (`font-variant-numeric: tabular-nums`) on all nightly rates, taxes, and checkout totals.
- **Measure & Hierarchy:** Constrain body prose to `65ch` max; rely on font scale, weight, and spacing above headings rather than decorative kickers.

## 4. Component Stylings
- **Primary Action Button (`.btn-reserve`):** Solid `#FEA802` fill, `#012342` bold uppercase label, `8px` radius, `46px+` min-height, soft gold shadow (`0 8px 20px rgba(254, 168, 2, 0.28)`), `26px` horizontal padding.
- **Secondary Action Button (`.btn-ghost`):** Translucent white fill, `1.5px solid #012342` full border, `8px` radius, `44px+` min-height; transitions to navy fill with gold text on hover.
- **Form Fields (`.bfield input, .bfield select`):** Minimum height `46px`, `8px` radius, `1px solid #ddd6ca` full border (or white translucent border inside dark glass), `#012342` text, `12px` horizontal padding, visible `3px solid #FEA802` `:focus-visible` ring.
- **Surface Cards (`.checkout-panel`, `.summary-card`):** Pure white (`#ffffff`) or warm ivory (`#fcfaf6`) fill, `12px` radius, `1px solid #ddd6ca` full border, soft offset shadow (`0 12px 32px rgba(1, 35, 66, 0.08)`).
- **Payment Method Badges:** Compact `6px`-radius neutral chips (`1px solid #ddd6ca`) pairing crisp monochrome/brand inline SVGs with clear text labels (Cards, Apple Pay, Google Pay, Cash App Pay, PayPal, Venmo).

## 5. Hero Section
Full-bleed architectural photography (`hero--compact` on direct booking & checkout routes) anchored by a crisp top navigation bar (white logo plate, centered `Akron, Ohio` wordmark, 4-link nav with gold dot separators). On `direct/index.html`, the hero holds the glass booking bar; on `direct/checkout.html`, a streamlined compact navy header transitions straight into the checkout workspace so guests reach payment controls above the fold without scrolling.

## 6. Layout Principles
- **Container Max-Width:** `1160px–1240px` centered with `20px` horizontal gutters on desktop, `14px–16px` on mobile.
- **Checkout Grid:** Two-column asymmetric desktop split (`minmax(0, 1.35fr) minmax(320px, 0.9fr)` with `28px` gap) keeping guest details + payment element on the left and a sticky stay summary + transparent `$0` cleaning fee breakdown on the right.
- **Spacing Rhythm:** `12px–16px` inside grouped form rows, `24px–32px` between logical checkout sections, `48px–64px` outer band padding.

## 7. Responsive Rules
- **Desktop (`1440px`):** Full 3-column header (`plate` / `Akron, Ohio` / `nav`), 2-column checkout workspace with sticky summary card on the right.
- **Tablet (`<= 1020px`):** Checkout collapses cleanly to a single column with the stay summary pinned above or cleanly expandable before payment; booking date fields wrap 2×2.
- **Mobile (`390px`):** Header becomes 2-row (`plate` + `Akron, Ohio`, nav centered below); all inputs, wallet buttons, and pay CTAs span `100%` width at `>= 46px` height; zero horizontal overflow (`scrollWidth <= innerWidth`).

## 8. Motion & Interaction (Code-Phase Intent)
- Smooth `160ms ease` transitions on button fills, border highlights, and elevation shadows (`transform: translateY(-1px)` on primary CTA hover).
- Inline validation feedback on blur/submit with `aria-live="polite"` status announcements and error scroll/focus management.
- Live quote recalculation when stay, check-in, check-out, or guest count changes.
- `@media (prefers-reduced-motion: reduce)` disables smooth scroll and hover transforms cleanly.

## 9. Anti-Patterns (Banned)
- **No internal jargon:** Never display internal system, agent, or API terms in guest-facing copy.
- **No hidden fees:** Always surface `$0` cleaning fee clearly alongside nightly subtotal and estimated lodging taxes.
- **No fake payment confirmation:** Never mark a reservation paid in the browser when Stripe is unconfigured or awaiting redirect/webhook confirmation; clearly label test-mode simulations.
- **No decorative eyebrows or one-sided borders:** Headings stand on their own without small-caps kickers above them; rounded cards use full borders, never single-side accent strips.
- **No Netlify or Vercel configuration files:** Strictly static GitHub Pages + Supabase Edge Functions.
