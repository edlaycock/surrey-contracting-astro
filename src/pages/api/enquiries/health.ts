import type { APIRoute } from 'astro';
import { health } from '../../../lib/enquiryStore.ts';
import { env, safeEqual } from '../../../lib/monitor.ts';

// Weekly enquiry monitor (Cumulus enquiry reliability design, Dec 2026).
// GET /api/enquiries/health with "Authorization: Bearer <MONITOR_TOKEN>". ?id=<enquiry id> adds the status of that
// test enquiry. Returns store and delivery figures only, never enquiry content.
export const prerender = false;

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });

export const GET: APIRoute = async ({ request }) => {
  const auth = request.headers.get('authorization') || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  if (!safeEqual(token, env('MONITOR_TOKEN'))) return json({ ok: false, error: 'Unauthorised' }, 401);
  const id = new URL(request.url).searchParams.get('id');
  return json(await health(env, id));
};
