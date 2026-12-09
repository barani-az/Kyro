/**
 * The browser version listens on this machine only, but any web page open in the user's browser can still
 * send requests to 127.0.0.1. This says why a request is refused, or nothing when it is our own page's.
 */
export function refusal(req: { method?: string; headers: Record<string, string | string[] | undefined> }, port: number): string | undefined {
  const names = [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`];
  // A website can point its own name at 127.0.0.1 (DNS rebinding); the Host header still carries that name.
  if (!names.includes(String(req.headers.host ?? '').toLowerCase())) return 'Unexpected Host header.';
  const origin = req.headers.origin;
  if (origin && !names.some((n) => origin === `http://${n}`)) return 'Unexpected Origin.';
  // Another site can post plain text or a form without asking first; JSON needs a preflight we never answer.
  if (req.method !== 'GET' && !/^application\/json\b/i.test(String(req.headers['content-type'] ?? ''))) return 'Requests must be JSON.';
  return undefined;
}
