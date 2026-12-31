// Decides owner or guest for a signed-in Oilgate ID.
// The answer comes from Oilgate ID itself (every email of one person shares one
// profile), so no email address is listed here. An address Oilgate ID locks as a
// customer comes back with role "client" and is always a guest.

export function isOwnerProfile(me: unknown): boolean {
  const m = (me || {}) as { role?: unknown; apps?: unknown };
  if (m.role === 'client' || !Array.isArray(m.apps)) return false;
  return m.apps.some((a) => a?.slug === 'crew' && a?.level === 'owner');
}

// Reads the Oilgate ID profile, with one retry. null means it could not be read.
export async function readOilgateProfile(
  oilgateIdUrl: string,
  token: string,
  fetchImpl: typeof fetch = fetch
): Promise<Record<string, any> | null> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetchImpl(`${oilgateIdUrl}/functions/v1/oilgate-id/me`, {
        headers: { 'Authorization': `Bearer ${token}` },
        signal: AbortSignal.timeout(5000)
      });
      if (res.ok) return await res.json();
    } catch { /* try once more */ }
  }
  return null;
}

// What the site gets in place of a guest account. The back end address is a
// server setting (OVR_OWNER_HOME_URL), so it is not in the public code.
export function ownerAccountBody(user: { email: string; fullName: string }, homeUrl: string | undefined) {
  const url = String(homeUrl || '').trim();
  return {
    error: 'owner_account',
    ownerHome: url.startsWith('https://') ? url : null,
    email: user.email,
    fullName: user.fullName
  };
}
