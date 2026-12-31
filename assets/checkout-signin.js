// Checkout and OG-ID sign-in: signing in leaves the page and comes back, so what the guest has
// typed is kept in this tab (sessionStorage) for that one return. No price, payment or booking
// decision is made here, and no card field is ever read.

export const SIGNIN_DRAFT_KEY = 'ovr_signin_draft_v1';
const DRAFT_MAX_AGE_MS = 30 * 60 * 1000;
const TEXT_FIELDS = ['guestName', 'guestEmail', 'guestPhone', 'referralCode', 'selectedMethod'];

const tabStorage = () => window.sessionStorage;

function readDraft(storage) {
  try { return JSON.parse((storage ?? tabStorage()).getItem(SIGNIN_DRAFT_KEY) || 'null'); } catch { return null; }
}

function writeDraft(draft, storage) {
  try { (storage ?? tabStorage()).setItem(SIGNIN_DRAFT_KEY, JSON.stringify(draft)); } catch { /* storage blocked */ }
}

export function clearSignInDraft(storage) {
  try { (storage ?? tabStorage()).removeItem(SIGNIN_DRAFT_KEY); } catch { /* storage blocked */ }
}

/**
 * Keeps the guest's typed details for the return from OG-ID. `stay` names the checkout (home,
 * dates, guests, mode, reservation) and `returnPath` the page OG-ID comes back to. The terms box
 * is never kept.
 */
export function saveSignInDraft(fields, { stay, returnPath }, storage) {
  const draft = { at: Date.now(), stay, returnPath };
  for (const key of TEXT_FIELDS) draft[key] = String(fields[key] || '').slice(0, 200);
  writeDraft(draft, storage);
}

/** The callback page says how the sign-in ended. Only a finished one for this same page keeps the draft. */
export function settleSignInDraft(signedIn, dest, storage) {
  const draft = readDraft(storage);
  if (!draft) return;
  if (signedIn && draft.returnPath === dest) writeDraft({ ...draft, signedIn: true }, storage);
  else clearSignInDraft(storage);
}

/** Any page of this site is open again: what an unfinished or old sign-in left behind goes. */
export function dropUnfinishedSignInDraft(storage) {
  const draft = readDraft(storage);
  if (!draft || draft.signedIn !== true || Date.now() - Number(draft.at) >= DRAFT_MAX_AGE_MS) clearSignInDraft(storage);
}

/** The kept details, once, after a finished sign-in for this same stay. Anything else is erased. */
export function takeSignInDraft(stay, storage) {
  const draft = readDraft(storage);
  clearSignInDraft(storage);
  if (!draft || draft.signedIn !== true || draft.stay !== stay) return null;
  return Date.now() - Number(draft.at) < DRAFT_MAX_AGE_MS ? draft : null;
}

/**
 * Reasons the guest cannot leave for OG-ID right now, one per part of checkout ("card", "paypal",
 * "return"). Holding or releasing twice is harmless.
 */
export function createSignInHolds() {
  const holds = new Map();
  return {
    hold(part, reason) { holds.set(part, reason); },
    release(part) { holds.delete(part); },
    reason() { return [...holds.values()].pop() || ''; }
  };
}

/** False when Stripe's error leaves it open whether the payment went through. */
export function isDefinitePaymentError(error) {
  if (['api_connection_error', 'api_error'].includes(error?.type)) return false;
  return !['processing', 'succeeded', 'requires_capture'].includes(error?.payment_intent?.status);
}

/**
 * Where checkout sends the guest back to after signing in. The address is always built new, so
 * nothing a payment or photo ID return put in the current one goes along.
 * - Not paid (also after a failed payment): the same checkout with the stay as it is now, or the
 *   guest's own link (`guestLink`) while its stay is unchanged.
 * - Paid: that booking's confirmation, where its photo ID check is; never a payment form.
 */
export function signInReturnPath({ checkoutUrl, pathname, paid, bookingRef, isDepositOnly, guestLink }) {
  if (!paid) {
    if (guestLink) return `${pathname}?${new URLSearchParams({ g: guestLink })}`;
    const url = new URL(checkoutUrl);
    for (const [key, value] of [...url.searchParams]) if (!value) url.searchParams.delete(key);
    return `${pathname}${url.search}`;
  }
  if (bookingRef && !isDepositOnly) return `${pathname}?${new URLSearchParams({ didit_return: '1', booking_ref: bookingRef })}`;
  return '/account.html';
}
