// Weekly enquiry monitor support (Cumulus enquiry reliability design, Dec 2026).
// MONITOR_TOKEN (server .env, never the repo) authenticates both the test-mode header on /api/contact
// ("x-enquiry-test: <token>") and the health endpoint ("Authorization: Bearer <token>").
// Erasable TypeScript only: imported by scripts/check-enquiry-reliability.mjs under Node's type stripping.

import { createHash, timingSafeEqual } from 'node:crypto';

export const env = (key: string): string | undefined =>
  process.env[key] ?? ((import.meta.env ?? {}) as Record<string, string | undefined>)[key];

/** Constant-time comparison (of SHA-256 digests, so the length is not leaked either). */
export function safeEqual(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  const x = createHash('sha256').update(a).digest();
  const y = createHash('sha256').update(b).digest();
  return timingSafeEqual(x, y);
}
