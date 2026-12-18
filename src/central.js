// Link to the Nexorynth admin panel (one dashboard for every app).
//
// 1. The panel runs this app's platform admin (/api/platform) server to server, sending
//    CENTRAL_ADMIN_KEY in the x-central-admin-key header. Nobody signs in here for that any more.
//    Set LEGACY_PLATFORM_ADMIN=1 only to let PLATFORM_ADMIN_EMAILS use /api/platform directly again.
// 2. This app reports to the panel: customer requests become tickets, payments become revenue.
//    Needs ADMIN_PANEL_URL and ADMIN_PANEL_KEY (the project's API key from the panel).
//    Reporting never blocks or fails the request that triggered it.
import crypto from 'node:crypto';

const KEY = process.env.CENTRAL_ADMIN_KEY || '';
const PANEL_URL = (process.env.ADMIN_PANEL_URL || '').replace(/\/+$/, '');
const PANEL_KEY = process.env.ADMIN_PANEL_KEY || '';
export const LEGACY_PLATFORM_ADMIN = process.env.LEGACY_PLATFORM_ADMIN === '1';

/** The acting panel user when the request carries the right key, otherwise null. */
export function centralAdmin(req) {
  const sent = req.get('x-central-admin-key');
  if (!KEY || !sent) return null;
  const a = Buffer.from(String(sent));
  const b = Buffer.from(KEY);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  const actor = String(req.get('x-central-admin-actor') || 'admin-panel').slice(0, 120);
  return { id: null, org_id: null, name: `Admin panel (${actor})`, email: actor, role: 'owner', platform_admin: true, central: true };
}

async function panel(method, path, body) {
  if (!PANEL_URL || !PANEL_KEY) return null;
  try {
    const res = await fetch(PANEL_URL + path, {
      method,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${PANEL_KEY}` },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok && res.status !== 404) console.warn(`[central] ${method} ${path} answered ${res.status}`);
    return res.ok ? await res.json().catch(() => null) : null;
  } catch (e) {
    console.warn('[central] could not reach the admin panel:', e.message);
    return null;
  }
}

const KIND = { setup: 'Setup fee', subscription: 'Subscription', extra_user: 'Extra users', extra_company: 'Extra company', other: 'Other income' };

/** A customer request, as a ticket. */
export function reportRequest(r, user) {
  const TYPE = { bug: 'bug', support: 'support', add_business: 'billing', add_user: 'billing', other: 'other' };
  const details = Object.entries(r.payload || {}).map(([k, v]) => `${k.replace(/_/g, ' ')}: ${v}`).join('\n');
  void panel('POST', '/api/v1/tickets', {
    title: r.subject,
    description: [r.message, details].filter(Boolean).join('\n\n'),
    type: TYPE[r.kind] || 'other',
    priority: r.kind === 'bug' ? 'high' : 'medium',
    reporter: { name: user.name, email: user.email },
    externalRef: `dist-request:${r.id}`,
    metadata: { customer: { id: user.org_id, name: user.org_name }, kind: r.kind, role: user.role },
  });
}

/** A payment recorded for a business, as income. */
export function reportPayment(p, orgName) {
  void panel('POST', '/api/v1/revenue', {
    kind: 'income',
    amount: Number(p.amount),
    date: String(p.paid_on).slice(0, 10),
    category: KIND[p.kind] || 'Other income',
    client: orgName || '',
    note: p.note || '',
    externalRef: `dist-pay:${p.id}`,
  });
}

export function removePayment(id) {
  void panel('DELETE', `/api/v1/revenue?externalRef=${encodeURIComponent(`dist-pay:${id}`)}`);
}
