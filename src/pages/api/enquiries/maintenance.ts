import type { APIRoute } from 'astro';
import { purgeTestLines } from '../../../lib/enquiryStore.ts';
import { env, safeEqual } from '../../../lib/monitor.ts';

// POST /api/enquiries/maintenance with "Authorization: Bearer <MONITOR_TOKEN>". Called by the weekly monitor and the
// post-deploy gate. Removes test enquiries older than 7 days. Real and spam retention: see the TODO in enquiryStore.ts.
export const prerender = false;

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });

export const POST: APIRoute = async ({ request }) => {
  const auth = request.headers.get('authorization') || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  if (!safeEqual(token, env('MONITOR_TOKEN'))) return json({ ok: false, error: 'Unauthorised' }, 401);
  try {
    return json({ ok: true, testPurged: await purgeTestLines() });
  } catch (e) {
    console.error(`[enquiries] purge failed: ${(e as Error)?.name || 'Error'}`);
    return json({ ok: false, error: 'Purge failed' }, 500);
  }
};
