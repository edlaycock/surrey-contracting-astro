// Durable, append-only record of every valid enquiry (Cumulus enquiry reliability design, Dec 2026).
//
// /api/contact writes the enquiry here BEFORE it tries SMTP2GO, then appends a status line with the email result
// (and, later, the YourTradeQuotes relay result). One JSON object per line in
//   $ENQUIRY_DATA_DIR/enquiries.jsonl   (default /data, the Docker named volume "surrey-contracting-enquiries")
// Line types:
//   { type: "enquiry", id, created_at, is_test, is_spam, fields..., email_status: "pending" | "skipped" }
//   { type: "status",  id, at, email_status?, provider_id?, last_error?, ytq_status? }
// Each append is fsynced before it resolves. The latest status line for an id wins.
// is_spam: a honeypot hit, stored (never silently discarded) with email_status "skipped" and never emailed.
//
// Retention: purgeTestLines() (POST /api/enquiries/maintenance, called by the weekly monitor and the deploy gate)
// removes test enquiries older than 7 days and their status lines.
// TODO(Ed): choose a retention period for real and spam enquiries (design default 24 months; the privacy policy
// currently says "as long as necessary"), then extend purgeTestLines and update the privacy policy to match.
//
// The named volume lives outside the deploy folder, so the workflow's rsync --delete cannot remove it, and
// `docker compose up -d --build` keeps it. Only `docker compose down -v` or `docker volume rm` would delete it.
//
// Logs never carry personal data: only the enquiry id and the error type.
//
// Imported directly by scripts/check-enquiry-reliability.mjs under Node's type stripping: erasable TypeScript only,
// extension-explicit imports.

import { open, mkdir, readFile, writeFile, rename, access, constants } from 'node:fs/promises';
import { join } from 'node:path';

export const FILE_NAME = 'enquiries.jsonl';

export function dataDir(): string {
  return process.env.ENQUIRY_DATA_DIR || '/data';
}

export function storePath(): string {
  return join(dataDir(), FILE_NAME);
}

export interface EnquiryRecord {
  id: string;
  created_at: string;
  is_test: boolean;
  is_spam?: boolean;
  name: string;
  email: string;
  phone: string;
  company: string;
  postcode: string;
  services: string;
  source: string;
  message: string;
  page: string;
  lead_source: string;
}

export interface StatusUpdate {
  email_status?: 'sent' | 'failed';
  provider_id?: string | null;
  last_error?: string | null;
  ytq_status?: 'delivered' | 'failed' | 'skipped';
}

// Every write to the file goes through this chain, so the purge's read-and-rewrite can never lose an append made
// in the meantime. One Node process (one container) owns the file.
let chain: Promise<unknown> = Promise.resolve();
function locked<T>(fn: () => Promise<T>): Promise<T> {
  const run = chain.then(fn, fn);
  chain = run.catch(() => undefined);
  return run;
}

// Appends one line and fsyncs. Throws on failure (callers decide what that means).
function appendLine(obj: unknown): Promise<void> {
  return locked(() => appendLineNow(obj));
}

async function appendLineNow(obj: unknown): Promise<void> {
  await mkdir(dataDir(), { recursive: true });
  const fh = await open(storePath(), 'a', 0o600);
  try {
    await fh.write(JSON.stringify(obj) + '\n');
    await fh.datasync();
  } finally {
    await fh.close();
  }
}

/** Stores a new enquiry. Returns true when it is on disk; never throws. */
export async function insertEnquiry(rec: EnquiryRecord): Promise<boolean> {
  try {
    await appendLine({ type: 'enquiry', ...rec, is_spam: rec.is_spam === true, email_status: rec.is_spam ? 'skipped' : 'pending' });
    return true;
  } catch (e) {
    console.error(`[enquiries] enquiry ${rec.id} NOT stored: ${(e as Error)?.name || 'Error'} ${(e as NodeJS.ErrnoException)?.code || ''}`);
    return false;
  }
}

/** Records an outcome for a stored enquiry. Never throws. */
export async function updateEnquiry(id: string, update: StatusUpdate): Promise<boolean> {
  try {
    await appendLine({ type: 'status', id, at: new Date().toISOString(), ...update });
    return true;
  } catch (e) {
    console.error(`[enquiries] status for ${id} not stored: ${(e as Error)?.name || 'Error'} ${(e as NodeJS.ErrnoException)?.code || ''}`);
    return false;
  }
}

interface Merged {
  id: string;
  created_at: string;
  is_test: boolean;
  is_spam: boolean;
  email_status: string;
  provider_id: string | null;
  ytq_status: string | null;
}

/** Reads the log and merges status lines into their enquiries. Unparseable lines are skipped. */
export async function readAll(): Promise<Map<string, Merged>> {
  const out = new Map<string, Merged>();
  let text = '';
  try {
    text = await readFile(storePath(), 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') return out;
    throw e;
  }
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let o: Record<string, unknown>;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    const id = String(o.id || '');
    if (!id) continue;
    if (o.type === 'enquiry') {
      out.set(id, {
        id,
        created_at: String(o.created_at || ''),
        is_test: o.is_test === true,
        is_spam: o.is_spam === true,
        email_status: String(o.email_status || 'pending'),
        provider_id: null,
        ytq_status: null,
      });
    } else if (o.type === 'status') {
      const r = out.get(id);
      if (!r) continue;
      if (typeof o.email_status === 'string') r.email_status = o.email_status;
      if (typeof o.provider_id === 'string') r.provider_id = o.provider_id;
      if (typeof o.ytq_status === 'string') r.ytq_status = o.ytq_status;
    }
  }
  return out;
}

export interface Health {
  storeWritable: boolean;
  emailKeyPresent: boolean;
  monitorEmailPresent: boolean;
  ytqKeyPresent: boolean;
  lastRealEnquiryAt: string | null;
  realLast7d: number | null;
  unsentCount: number | null;
  oldestUnsentAt: string | null;
  /** Honeypot hits stored in the last 7 days (not emailed). */
  spamCount: number | null;
  storeError?: string;
  test?: { found: boolean; emailStatus: string | null; providerId: string | null };
}

/** Health figures for the weekly monitor. Never returns enquiry content. */
export async function health(env: (k: string) => string | undefined, testId?: string | null): Promise<Health> {
  const h: Health = {
    storeWritable: false,
    emailKeyPresent: Boolean(env('SMTP2GO_API_KEY')),
    monitorEmailPresent: Boolean(env('MONITOR_EMAIL')),
    ytqKeyPresent: Boolean(env('YTQ_SECRET_KEY')),
    lastRealEnquiryAt: null,
    realLast7d: null,
    unsentCount: null,
    oldestUnsentAt: null,
    spamCount: null,
  };
  try {
    await mkdir(dataDir(), { recursive: true });
    await access(dataDir(), constants.W_OK);
    h.storeWritable = true;
  } catch (e) {
    h.storeError = `${(e as Error)?.name || 'Error'} ${(e as NodeJS.ErrnoException)?.code || ''}`.trim();
  }
  try {
    const all = await readAll();
    const weekAgo = new Date(Date.now() - 7 * 864e5).toISOString();
    const stale = new Date(Date.now() - 5 * 60e3).toISOString();
    const real = [...all.values()].filter((r) => !r.is_test && !r.is_spam);
    h.spamCount = [...all.values()].filter((r) => r.is_spam && r.created_at >= weekAgo).length;
    h.lastRealEnquiryAt = real.map((r) => r.created_at).sort().pop() || null;
    h.realLast7d = real.filter((r) => r.created_at >= weekAgo).length;
    const unsent = real.filter((r) => r.email_status === 'failed' || (r.email_status === 'pending' && r.created_at < stale));
    h.unsentCount = unsent.length;
    h.oldestUnsentAt = unsent.map((r) => r.created_at).sort()[0] || null;
    if (testId) {
      const t = all.get(testId);
      h.test = t && t.is_test
        ? { found: true, emailStatus: t.email_status, providerId: t.provider_id }
        : { found: false, emailStatus: null, providerId: null };
    }
  } catch (e) {
    h.storeError = `${(e as Error)?.name || 'Error'} ${(e as NodeJS.ErrnoException)?.code || ''}`.trim();
    if (testId) h.test = { found: false, emailStatus: null, providerId: null };
  }
  return h;
}

/**
 * Removes test enquiries older than maxAgeMs (default 7 days) and their status lines. Real and spam lines are kept
 * (see the retention TODO at the top). Rewrites through a temp file and rename, under the write lock.
 * Returns the number of test enquiries removed.
 */
export function purgeTestLines(now = Date.now(), maxAgeMs = 7 * 864e5): Promise<number> {
  return locked(async () => {
    let text = '';
    try {
      text = await readFile(storePath(), 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') return 0;
      throw e;
    }
    const cutoff = new Date(now - maxAgeMs).toISOString();
    const drop = new Set<string>();
    const parsed = text.split('\n').filter((l) => l.trim()).map((line) => {
      try {
        return { line, o: JSON.parse(line) as Record<string, unknown> };
      } catch {
        return { line, o: null };
      }
    });
    for (const { o } of parsed) {
      if (o && o.type === 'enquiry' && o.is_test === true && String(o.created_at || '') < cutoff) drop.add(String(o.id));
    }
    if (!drop.size) return 0;
    // Unparseable lines are kept as they are: the purge only ever removes test data.
    const kept = parsed.filter(({ o }) => !(o && drop.has(String(o.id)))).map(({ line }) => line);
    const tmp = storePath() + '.tmp';
    await writeFile(tmp, kept.length ? kept.join('\n') + '\n' : '', { mode: 0o600 });
    const fh = await open(tmp, 'r');
    try { await fh.datasync(); } finally { await fh.close(); }
    await rename(tmp, storePath());
    return drop.size;
  });
}
