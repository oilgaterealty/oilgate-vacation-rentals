// Shared PostgREST filter helpers for Supabase Edge Functions.

/**
 * Escapes PostgreSQL LIKE/ILIKE pattern wildcards (\, %, _) so user-supplied
 * values such as email addresses match literally (case-insensitively) rather
 * than acting as wildcard patterns.
 */
export function escapePostgrestIlike(value: string): string {
  return String(value ?? '').replace(/([\\%_])/g, '\\$1');
}
