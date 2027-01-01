# Oilgate Vacation Rentals — Roadmap

## What this does

This page holds the owner's standing goals for the Oilgate Vacation Rentals site so every agent
working here builds toward the same finish line.

## Standing goal: replace Lodgify by May 2027 (LaVante, owner)

Oilgate Vacation Rentals must be ready to replace Lodgify by **May 2027**.

- **Mirror the backend.** Bookings, calendars/availability, rates and fees, guest records and
  payouts live in Oilgate's own backend, kept in step with Lodgify while both run.
- **Mirror the Guest Inbox.** Every guest conversation in Lodgify's inbox also lands in an
  Oilgate Guest Inbox, with the same threads, guests and booking links.
- **Test parity continuously.** Automated checks compare Oilgate's copy with Lodgify on a schedule
  (bookings, availability, prices, messages) and flag any drift, so we know at all times how
  close we are to switching off Lodgify.
- **Cutover rule.** Lodgify is retired only after parity checks run clean and the owner says go.

## Phases

| Phase | What ships | Status |
| --- | --- | --- |
| 1 | Oilgate ID sign-in on every page (Google, email link, password), account circle with the person's Oilgate apps, header re-layout | Shipped 2026-12-12 |
| 2 | **My Stays & Inbox** (a signed-in guest's bookings and messages) and **Oilgate Points & Referral Link** | Planned (teased in the account menu) |
| 3 | Backend + Guest Inbox mirror of Lodgify with continuous parity tests | Planned, due before May 2027 |
| 4 | Lodgify cutover | After clean parity + owner go |

## Oilgate ID notes

- Hub: Supabase project `qapbcjvcslablonfpuyd` (same as oilgateai.com and ops.oilgaterealty.com).
- Sign-in is one button, "Continue With OG-ID", on the shared card (`assets/og-id.js`, a plain-JS
  copy of oilgate-ai `og-id-login-card.tsx` and `og-id-kit.ts`). Google and the emailed 6-digit
  code live on id.oilgateai.com. Return page: `/ogid-callback`.
- Install App: `assets/og-id-install.js` and `assets/site.webmanifest`.
- Hub-side setting this site needs: app `vacation-rentals` registered with the address
  `https://vacationrentals.oilgaterealty.com`.
