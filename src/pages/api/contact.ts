import type { APIRoute } from 'astro';
import { buildYtqPayload, forwardToYtq } from '../../lib/ytqRelay.ts';
import { insertEnquiry, updateEnquiry } from '../../lib/enquiryStore.ts';
import { env, safeEqual } from '../../lib/monitor.ts';

// Runs on the server (not prerendered) so the SMTP2GO API key stays secret.
// Sends via the SMTP2GO HTTP API: https://developers.smtp2go.com/
//
// Enquiry reliability (Cumulus reference design, Dec 2026):
//  1. Every valid enquiry is appended to the enquiry store (src/lib/enquiryStore.ts, Docker volume) BEFORE any email.
//  2. The visitor gets {ok:true} when SMTP2GO accepted the email (HTTP 2xx, data.succeeded >= 1, data.failed === 0):
//     the enquiry has reached the client. If the store failed but the email was accepted, the answer is still 200,
//     with an error log "STORE_FAILED <id>" and an ALERT_WEBHOOK_URL alert if set. If the email was not accepted the answer
//     is a 5xx with the phone number and email address, whether or not the enquiry was stored.
//  3. The YourTradeQuotes relay still runs for every real enquiry and is still not awaited: it never delays or
//     decides the visitor's answer. Its outcome is recorded in the store when it finishes.
//  4. "x-enquiry-test: <MONITOR_TOKEN>" switches to test mode: stored with is_test, emailed only to MONITOR_EMAIL with a
//     "[TEST] " subject and no BCC, never relayed to YourTradeQuotes. A wrong token is refused (403), so a misconfigured
//     monitor can never send a test to the client.
//  5. Optional ALERT_WEBHOOK_URL: JSON POST (no enquiry content) when an enquiry could not be stored or emailed.
//  6. Honeypot hits are never silently discarded: stored with is_spam (email_status "skipped"), not emailed, not sent
//     to YourTradeQuotes, answered 200. Counted as spamCount in the health endpoint.
export const prerender = false;

const PHONE = '01483 323568';
const PUBLIC_EMAIL = 'info@surreycontracting.co.uk';
export const SEND_FAILED = `Sorry, we couldn't send your enquiry. Please call us on ${PHONE} or email ${PUBLIC_EMAIL}.`;
export const TEST_PREFIX = '[TEST] ';
const AGENCY_BCC = 'elaycock@cumulusdigital.co.uk';

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });

const SMTP2GO_DEFAULT_ENDPOINT = 'https://api.smtp2go.com/v3/email/send';

interface SendResult { ok: boolean; providerId?: string; error?: string }

// Strict SMTP2GO acceptance: HTTP 2xx, succeeded >= 1, failed === 0, no error in the body.
async function sendViaSmtp2go(apiKey: string, message: Record<string, unknown>): Promise<SendResult> {
  let res: Response;
  try {
    res = await fetch(env('SMTP2GO_ENDPOINT') || SMTP2GO_DEFAULT_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Smtp2go-Api-Key': apiKey },
      body: JSON.stringify(message),
      signal: AbortSignal.timeout(12000),
    });
  } catch (err) {
    return { ok: false, error: `SMTP2GO unreachable: ${(err as Error)?.name || 'Error'}` };
  }
  const data = await res.json().catch(() => ({}));
  const d = (data && data.data) || {};
  const succeeded = Number(d.succeeded ?? 0);
  const failed = Number(d.failed ?? 0);
  if (!res.ok || !(succeeded >= 1) || failed !== 0 || d.error || d.error_code) {
    return {
      ok: false,
      error: `SMTP2GO HTTP ${res.status}, succeeded ${succeeded}, failed ${failed}${d.error_code ? `, ${d.error_code}` : ''}`,
    };
  }
  return { ok: true, providerId: typeof d.email_id === 'string' ? d.email_id : undefined };
}

async function alert(event: string, detail: Record<string, unknown>): Promise<void> {
  const url = env('ALERT_WEBHOOK_URL');
  if (!url) return;
  try {
    await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ site: 'surreycontracting.co.uk', event, ...detail, at: new Date().toISOString() }),
      signal: AbortSignal.timeout(5000),
    });
  } catch {
    console.error('[contact] alert webhook failed');
  }
}

export const POST: APIRoute = async ({ request }) => {
  // Test mode is decided first, from the header alone, so a bad token sends nothing anywhere.
  const testHeader = request.headers.get('x-enquiry-test');
  let isTest = false;
  if (testHeader !== null) {
    if (!safeEqual(testHeader, env('MONITOR_TOKEN'))) return json({ ok: false, success: false, error: 'Bad test token' }, 403);
    if (!env('MONITOR_EMAIL')) return json({ ok: false, success: false, error: 'MONITOR_EMAIL is not set' }, 503);
    isTest = true;
  }

  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return json({ ok: false, error: 'Invalid form submission.' }, 400);
  }

  const get = (k: string) => (form.get(k) ?? '').toString().trim().slice(0, 5000);

  const name = get('name');
  const email = get('email');
  const phone = get('phone');
  const company = get('company');
  const svc = form.getAll('svc').map((s) => s.toString().slice(0, 200)).slice(0, 20);
  const services = svc.join(', ');
  const postcode = get('postcode');
  const message = get('message');
  const source = get('source');
  const leadSource = get('leadSource');
  const page = get('page') || (request.headers.get('referer') || '').slice(0, 2000);
  const fields = { name, email, phone, company, postcode, services, source, message, page, lead_source: leadSource };

  // Honeypot: hidden "_honeypot" field is invisible to users; bots fill it. Stored as spam, never emailed, never
  // relayed, answered as if it worked. Checked before validation so every hit is kept.
  if (get('_honeypot')) {
    const spamId = globalThis.crypto.randomUUID();
    await insertEnquiry({ id: spamId, created_at: new Date().toISOString(), is_test: isTest, is_spam: true, ...fields });
    return json({ ok: true, success: true, id: spamId });
  }

  if (!name || !email) {
    return json({ ok: false, error: 'Please provide your name and email.' }, 400);
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return json({ ok: false, error: 'Please provide a valid email address.' }, 400);
  }

  // 1. Store before anything is sent.
  const id = globalThis.crypto.randomUUID();
  const stored = await insertEnquiry({ id, created_at: new Date().toISOString(), is_test: isTest, ...fields });

  // 2. YourTradeQuotes (owner decision, Ed, 15 Oct 2026): every valid real enquiry goes to YTQ whatever happens
  // to the email. Not awaited: never delays or changes the visitor's answer. Outcome recorded when it finishes.
  // Inert until YTQ_SECRET_KEY is set on the server. Test enquiries never go to YTQ (the client's account).
  if (!isTest) {
    const ytqPayload = buildYtqPayload({ name, email, phone, company, postcode, message, page, svc, source, leadSource });
    void forwardToYtq(ytqPayload, { key: env('YTQ_SECRET_KEY'), endpoint: env('YTQ_ENDPOINT') })
      .then((r) => (stored ? updateEnquiry(id, { ytq_status: r.skipped ? 'skipped' : r.delivered ? 'delivered' : 'failed' }) : undefined))
      .catch(() => console.error('[contact] YTQ relay threw'));
  }

  // 3. Email
  const apiKey = env('SMTP2GO_API_KEY');
  const to = isTest ? (env('MONITOR_EMAIL') as string) : env('CONTACT_TO') || 'info@surreycontracting.co.uk';
  const from = env('CONTACT_FROM') || 'Surrey Contracting Website <website@surreycontracting.co.uk>';

  const lines = [
    'New enquiry from the website',
    '',
    `Name:      ${name}`,
    `Email:     ${email}`,
    `Phone:     ${phone || '—'}`,
    `Company:   ${company || '—'}`,
    `Postcode:  ${postcode || '—'}`,
    `Services:  ${services || '—'}`,
    `Heard via: ${source || '—'}`,
    '',
    'Message:',
    message || '—',
    '',
    `Page:      ${page || '—'}`,
    `Enquiry:   ${id}${stored ? '' : ' (NOT stored on the website)'}`,
  ];

  const result: SendResult = apiKey
    ? await sendViaSmtp2go(apiKey, {
        sender: from,
        to: [to],
        ...(isTest ? {} : { bcc: [AGENCY_BCC], custom_headers: [{ header: 'Reply-To', value: email }] }),
        subject: `${isTest ? TEST_PREFIX : ''}Website enquiry — ${name}`,
        text_body: lines.join('\n'),
      })
    : { ok: false, error: 'SMTP2GO_API_KEY is not set' };

  if (stored) {
    await updateEnquiry(id, result.ok
      ? { email_status: 'sent', provider_id: result.providerId ?? null, last_error: null }
      : { email_status: 'failed', provider_id: null, last_error: result.error ?? 'unknown' });
  }

  if (!result.ok) {
    console.error(`[contact] enquiry ${id} email failed: ${result.error}`);
    void alert('email_failed', { id, stored, test: isTest, error: result.error });
    return json({ ok: false, success: false, id, stored, error: SEND_FAILED }, apiKey ? 502 : 503);
  }
  if (!stored) {
    // The email reached the client, so the visitor is told it was sent; Ed is told the store is broken.
    console.error(`STORE_FAILED ${id}`);
    void alert('store_failed', { id, test: isTest });
    return json({ ok: true, success: true, id, stored: false });
  }
  return json({ ok: true, success: true, id });
};
