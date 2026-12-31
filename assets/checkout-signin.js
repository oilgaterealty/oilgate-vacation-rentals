// Checkout and OG-ID sign-in: signing in leaves the page and comes back, so what the guest has
// typed is kept in this tab (sessionStorage, one use, 30 minutes). No price, payment or booking
// decision is made here, and no card field is ever read.

export const SIGNIN_DRAFT_KEY = 'ovr_signin_draft_v1';
const DRAFT_MAX_AGE_MS = 30 * 60 * 1000;
const TEXT_FIELDS = ['guestName', 'guestEmail', 'guestPhone', 'referralCode', 'lodgifyReservationId', 'channelSource', 'selectedMethod'];

/** Keeps the guest's typed details for the return from OG-ID. The terms box is never kept. */
export function saveSignInDraft(fields, storage = window.sessionStorage) {
  const draft = { at: Date.now() };
  for (const key of TEXT_FIELDS) draft[key] = String(fields[key] || '').slice(0, 200);
  try { storage.setItem(SIGNIN_DRAFT_KEY, JSON.stringify(draft)); } catch { /* storage blocked */ }
}

/** The kept details, once. Null when there are none or they are too old. */
export function takeSignInDraft(storage) {
  try {
    const store = storage ?? window.sessionStorage;
    const draft = JSON.parse(store.getItem(SIGNIN_DRAFT_KEY) || 'null');
    if (!draft) return null;
    store.removeItem(SIGNIN_DRAFT_KEY);
    return Date.now() - Number(draft.at) < DRAFT_MAX_AGE_MS ? draft : null;
  } catch {
    return null;
  }
}

/**
 * Where checkout sends the guest back to after signing in.
 * - Still choosing or typing: the same checkout with the stay as it is now.
 * - Already paid: the booking's confirmation, never a fresh payment form.
 */
export function signInReturnPath({ checkoutUrl, currentPath, isReturnPage, paid, bookingRef, isDepositOnly }) {
  if (!paid) {
    const url = new URL(checkoutUrl);
    for (const [key, value] of [...url.searchParams]) if (!value) url.searchParams.delete(key);
    return `${url.pathname}${url.search}`;
  }
  if (isReturnPage) return currentPath;
  if (bookingRef && !isDepositOnly) {
    return `${currentPath.split('?')[0]}?${new URLSearchParams({ didit_return: '1', booking_ref: bookingRef })}`;
  }
  return '/account.html';
}
