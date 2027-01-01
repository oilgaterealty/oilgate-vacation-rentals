// /ogid-callback: finishes an OG-ID sign-in for this static site, then returns the person to the
// page they started from (checkout keeps the chosen stay in that address).
import { captureOgIdReturn, finishOgIdSignIn, getOgIdClient, mountOgIdLoginCard, takePendingOgIdDest } from './og-id.js?v=20261231phones1';
import { settleSignInDraft } from './checkout-signin.js?v=20261231phones1';

// First thing: take the one-time code out of the address bar.
const isReturn = captureOgIdReturn();
const root = document.querySelector('[data-ogid-callback]');

async function run() {
  if (!isReturn) { mountOgIdLoginCard(root, { returnPath: '/' }); return; }
  mountOgIdLoginCard(root, { returnPath: '/', busy: true });
  let result;
  try {
    result = await finishOgIdSignIn(await getOgIdClient());
  } catch {
    result = { status: 'error', dest: takePendingOgIdDest() }; // the sign-in library itself could not load
  }
  if (result.status === 'restarting') return; // already on its way back to OG-ID
  settleSignInDraft(result.status === 'signed_in', result.dest);
  if (result.status === 'signed_in') {
    try { window.sessionStorage.setItem('ovr_fresh_signin', '1'); } catch { /* storage blocked */ }
    window.location.replace(result.dest);
    return;
  }
  mountOgIdLoginCard(root, { returnPath: result.dest, notices: [{ tone: 'error', text: 'OG-ID sign-in did not finish. Try again.' }] });
}

run();
