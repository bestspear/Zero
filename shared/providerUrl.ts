/** Check before appending a route. With a partial "https://" URL, the first
 * route component would otherwise become the destination hostname. */
export function validProviderBaseUrl(value: string): boolean {
  const base = value.trim();
  if (!base) return true; // The selected protocol supplies its own default.
  if (!/^https?:\/\/[^/\\?#\s]/i.test(base)) return false;
  try {
    const parsed = new URL(base);
    return !!parsed.hostname && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}
