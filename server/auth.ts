// Server-side auth for the CRM API. Fails CLOSED: if the secrets below are not
// set in the environment, every route except /health answers 401.
// Env: CRM_SESSION_SECRET (>=32 chars), CRM_PIN_PRANJAL, CRM_PIN_SHUBHAM.
// No credentials are stored in source.
import crypto from 'crypto';
import type { Request, Response, NextFunction, Router } from 'express';

export type CrmUser = 'Pranjal' | 'Shubham';
const SESSION_MS = 12 * 60 * 60 * 1000;
const COOKIE = 'crm_session';
const secret = () => process.env.CRM_SESSION_SECRET || '';
const pins: Record<CrmUser, string> = {
  get Pranjal() { return process.env.CRM_PIN_PRANJAL || ''; },
  get Shubham() { return process.env.CRM_PIN_SHUBHAM || ''; },
} as any;

const b64 = (s: string) => Buffer.from(s).toString('base64url');
const sign = (p: string) => crypto.createHmac('sha256', secret()).update(p).digest('base64url');
const safeEq = (a: string, b: string) => {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};
const isSecure = (req: Request) => req.secure || req.headers['x-forwarded-proto'] === 'https';

export interface Session { user: CrmUser; exp: number; sid: string }
declare global { namespace Express { interface Request { crm?: Session } } }

function readSession(req: Request): Session | null {
  if (secret().length < 32) return null;
  const m = (req.headers.cookie || '').split(/;\s*/).find((c) => c.startsWith(COOKIE + '='));
  if (!m) return null;
  const [payload, mac] = m.slice(COOKIE.length + 1).split('.');
  if (!payload || !mac || !safeEq(mac, sign(payload))) return null;
  try {
    const s = JSON.parse(Buffer.from(payload, 'base64url').toString()) as Session;
    return s.exp > Date.now() && (s.user === 'Pranjal' || s.user === 'Shubham') ? s : null;
  } catch { return null; }
}
export const hasValidSession = (req: Request) => !!readSession(req);
const csrfFor = (s: Session) => sign('csrf.' + s.sid);

// login rate limit: 5 failures / 15 min per ip+user. In-memory (per serverless instance;
// a shared store is still needed for a hard guarantee).
const fails = new Map<string, { n: number; t: number }>();
function limited(key: string) {
  const f = fails.get(key);
  return !!f && Date.now() - f.t < 15 * 60 * 1000 && f.n >= 5;
}
function noteFail(key: string) {
  const f = fails.get(key);
  if (!f || Date.now() - f.t >= 15 * 60 * 1000) fails.set(key, { n: 1, t: Date.now() });
  else f.n++;
}

export function installAuth(router: Router) {
  router.post('/auth/login', (req: Request, res: Response) => {
    // login CSRF: cross-site forms cannot set this header or send JSON without a CORS preflight
    if (req.headers['x-requested-with'] !== 'crm' || !String(req.headers['content-type'] || '').includes('application/json'))
      return res.status(400).json({ error: 'Bad request' });
    const user = req.body?.user as CrmUser;
    const pin = String(req.body?.pin ?? '');
    const key = `${req.ip}|${user}`;
    if (secret().length < 32 || !(user === 'Pranjal' || user === 'Shubham') || !pins[user])
      return res.status(401).json({ error: 'Login unavailable' });
    if (limited(key)) return res.status(429).json({ error: 'Too many attempts. Try later.' });
    if (!safeEq(pin, pins[user])) { noteFail(key); return res.status(401).json({ error: 'Invalid login' }); }
    fails.delete(key);
    const s: Session = { user, exp: Date.now() + SESSION_MS, sid: crypto.randomBytes(12).toString('hex') };
    const p = b64(JSON.stringify(s));
    res.setHeader('Set-Cookie',
      `${COOKIE}=${p}.${sign(p)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MS / 1000}${isSecure(req) ? '; Secure' : ''}`);
    res.json({ user, csrf: csrfFor(s), expiresAt: s.exp });
  });
  router.post('/auth/logout', (_req, res) => {
    res.setHeader('Set-Cookie', `${COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`);
    res.json({ ok: true });
  });
  router.get('/auth/me', (req, res) => {
    const s = readSession(req);
    if (!s) return res.status(401).json({ error: 'Not signed in' });
    res.json({ user: s.user, csrf: csrfFor(s), expiresAt: s.exp });
  });
}

// Explicit allowlist: only these paths skip authentication.
const PUBLIC = new Set(['/health', '/auth/login', '/auth/logout', '/auth/me']);
const strip = (p: string) => p.replace(/^\/api(?=\/)/, '').replace(/\/+$/, '') || '/';

// Route policy. Deny by default for non-owner users: a route must be listed to be reachable by Pranjal.
//  - 'own-list'  : list route that honours ?sender=, forced to the session user
//  - 'own-record': record route; the record's sender_name must equal the session user
// Anything else (clients, activities, calendar, bulk, sync, supabase, settings) is owner-only
// until it is scoped per sender. Residual: this narrows Pranjal's access; it is not yet verified
// against the front-end, which may call owner-only routes.
const OWN_LIST = [/^\/dashboard$/, /^\/quotations$/, /^\/followups$/];
const OWN_RECORD = /^\/(quotations|followups)\/([^/]+)(\/.*)?$/;

export function makeRequireAuth(lookup: {
  quotationSender: (id: string) => string | undefined | null;
  followupSender: (id: string) => string | undefined | null;
}) {
  return function requireAuth(req: Request, res: Response, next: NextFunction) {
    const path = strip(req.path);
    if (PUBLIC.has(path)) return next();
    const s = readSession(req);
    if (!s) return res.status(401).json({ error: 'Authentication required' });
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
      const tok = String(req.headers['x-csrf-token'] || '');
      if (!safeEq(tok, csrfFor(s))) return res.status(403).json({ error: 'CSRF check failed' });
    }
    req.crm = s;
    if (s.user === 'Shubham') return next(); // owner: all routes
    // Pranjal
    if (OWN_LIST.some((r) => r.test(path)) && req.method === 'GET') {
      req.query.sender = 'Pranjal';
      delete (req.query as any).user;
      return next();
    }
    const m = OWN_RECORD.exec(path);
    if (m && !/^(bulk-assign|bulk-reschedule)$/.test(m[2])) {
      const owner = m[1] === 'quotations' ? lookup.quotationSender(m[2]) : lookup.followupSender(m[2]);
      if (owner === 'Pranjal') return next();
      return res.status(403).json({ error: 'Not your record' });
    }
    return res.status(403).json({ error: 'Owner only' });
  };
}
