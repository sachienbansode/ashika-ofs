'use strict';
/* override: true, because .env IS the single source of configuration here.
 *
 * dotenv's default is to leave alone anything already in process.env, and PM2
 * replays the environment it captured when the app was FIRST started. So a shell
 * that happened to carry NODE_ENV=dev months ago kept winning over a .env that
 * said production, and no amount of editing .env or restarting could dislodge it
 * — the fixed sign-in code stayed on a live desk and nothing on the box said why.
 * ecosystem.config.js already declares .env the one place configuration lives;
 * this is what makes that true. */
require('dotenv').config({ override: true });

const path = require('path');
const express = require('express');
const helmet = require('helmet');
const compression = require('compression');
const cookieParser = require('cookie-parser');
const rateLimit = require('express-rate-limit');

const { authMiddleware } = require('./middleware/auth');
const { requirePage } = require('./middleware/pageAccess');
const { registerPages } = require('./lib/pageRegistry');
const ofsDb = require('./db/ofsAdapter');
const ananta = require('./db/anantaAdapter');
const settings = require('./lib/settings');

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);

/*
 * Are we actually being served over TLS? Two CSP/HSTS features are actively
 * harmful when we are not:
 *   upgrade-insecure-requests — the browser rewrites every asset request to
 *     https://, which on a plain-http deployment goes nowhere. The HTML loads and
 *     every stylesheet and script silently fails, while curl (which does not
 *     enforce CSP) reports 200 for all of them.
 *   HSTS — pins the browser to https for the host.
 * Both are switched on the moment the desk is behind a certificate.
 */
const TLS = String(process.env.FORCE_HTTPS || process.env.COOKIE_SECURE || 'false') === 'true';

/* HSTS: two years, subdomains included, no preload.
 *
 * Reported as a finding because it was tied to TLS above, and TLS reads an env flag
 * that nobody had set — so the app served plain HTTP headers from behind an nginx
 * that was doing TLS perfectly well. The header only means anything over HTTPS, so
 * it is still gated, but on the PROTOCOL the request actually arrived on rather than
 * on a variable someone has to remember.
 *
 * preload is deliberately off: submitting to the preload list is a decision about
 * every ashikagroup.com subdomain forever, and it is not this app's to make. */
const HSTS_MAX_AGE = 63072000;                 // 2 years, in seconds

/* ---- security headers (CSP on; no inline/external script) ---- */
app.use(helmet({
  // Set per-request below, so it follows the real protocol rather than an env flag.
  hsts: false,
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'"],
      styleSrc: ["'self'"],
      imgSrc: ["'self'", 'data:'],
      connectSrc: ["'self'"],
      fontSrc: ["'self'"],
      objectSrc: ["'none'"],
      frameAncestors: ["'none'"],
      baseUri: ["'self'"],
      formAction: ["'self'"],
      // null removes helmet's default; [] enables it once TLS is on.
      upgradeInsecureRequests: TLS ? [] : null
    }
  },
  crossOriginEmbedderPolicy: false,
  referrerPolicy: { policy: 'same-origin' }
}));

/* ---- headers the VAPT asked for, and one it did not ----
 *
 * Permissions-Policy turns off browser features this app has no use for. Nothing
 * here needs a camera, a microphone or a location, so saying so costs nothing and
 * removes a whole class of "a script on the page asked for X" from the argument.
 *
 * HSTS goes on only for a request that ARRIVED over TLS: req.secure is true behind
 * nginx because trust proxy is set, and sending Strict-Transport-Security over
 * plain HTTP is both ignored and a nuisance on a developer's laptop. */
const PERMISSIONS_POLICY = [
  'accelerometer=()', 'autoplay=()', 'camera=()', 'display-capture=()',
  'encrypted-media=()', 'fullscreen=(self)', 'geolocation=()', 'gyroscope=()',
  'magnetometer=()', 'microphone=()', 'midi=()', 'payment=()', 'usb=()',
  'xr-spatial-tracking=()', 'interest-cohort=()'
].join(', ');

app.use((req, res, next) => {
  res.setHeader('Permissions-Policy', PERMISSIONS_POLICY);
  // Old Flash/Acrobat cross-domain policy files. We serve none; say so.
  res.setHeader('X-Permitted-Cross-Domain-Policies', 'none');
  if (TLS || req.secure || String(req.headers['x-forwarded-proto'] || '') === 'https') {
    res.setHeader('Strict-Transport-Security',
      'max-age=' + HSTS_MAX_AGE + '; includeSubDomains');
  }
  next();
});

/* ---- RFC 9116 disclosure policy ----
 *
 * A researcher who finds something in a bidding system needs somewhere to send it
 * that is not a support queue. The address is configuration, not a guess: without
 * SECURITY_CONTACT this serves nothing, because publishing a mailbox nobody reads is
 * worse than publishing none. */
const SECURITY_CONTACT = String(process.env.SECURITY_CONTACT || '').trim();
app.get('/.well-known/security.txt', (req, res) => {
  if (!SECURITY_CONTACT) return res.status(404).type('text/plain').send('Not found');
  const expires = new Date(Date.now() + 365 * 24 * 3600 * 1000).toISOString().replace(/\.\d+Z$/, 'Z');
  res.type('text/plain').send(
    [ 'Contact: ' + SECURITY_CONTACT,
      'Expires: ' + expires,
      'Preferred-Languages: en',
      'Canonical: ' + String(process.env.APP_URL || '').replace(/\/+$/, '') + '/.well-known/security.txt'
    ].join('\n') + '\n');
});

/* ---- CORS: explicit allow-list, never reflect the request origin ---- */
const ALLOWED = String(process.env.CORS_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
app.use((req, res, next) => {
  const o = req.headers.origin;
  if (o && ALLOWED.includes(o)) {
    res.setHeader('Access-Control-Allow-Origin', o);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
  }
  if (req.method === 'OPTIONS') return res.sendStatus(o && ALLOWED.includes(o) ? 204 : 403);
  next();
});

app.use(compression());
app.use(express.json({ limit: '2mb' }));
app.use(cookieParser());

/* ---- rate limits ---- */
const apiLimiter = rateLimit({ windowMs: 60 * 1000, max: 600, standardHeaders: true, legacyHeaders: false });
const writeLimiter = rateLimit({ windowMs: 60 * 1000, max: 120, standardHeaders: true, legacyHeaders: false });

app.get('/healthz', (req, res) => res.json({ ok: true, app: process.env.APP_NAME || 'ashika-ofs-app' }));
/** Both databases must answer - the desk is useless with either one down. */
app.get('/readyz', async (req, res) => {
  const out = { ok: true, ofs: null, ananta: null };
  for (const [key, db] of [['ofs', ofsDb], ['ananta', ananta]]) {
    try { await db.query('SELECT 1'); out[key] = { ok: true, target: db.label() }; }
    catch (e) { out.ok = false; out[key] = { ok: false, target: db.label(), error: e.message }; }
  }
  res.status(out.ok ? 200 : 503).json(out);
});

/* ---- session endpoints: deliberately BEFORE authMiddleware ---- */
app.use('/auth/staff', require('./routes/staffAuth'));   // staff, email + password (+ OTP)
app.use('/auth', require('./routes/auth'));                 // staff, via portal SSO
// Mounted BEFORE the client router: '/branch/start' would otherwise never be
// reached, because clientAuth owns '/start' on the same prefix.
app.use('/client/auth/branch', apiLimiter, require('./routes/branchAuth')); // branches + APs, email + OTP
app.use('/client/auth', apiLimiter, require('./routes/clientAuth'));        // clients, mobile + email + OTP

/* ---- the client's own view: gated by requireClient inside the router, NOT by
   requirePage. A client is not a platform user and holds no page grants. ---- */
app.use('/client/api', apiLimiter,
  // Clients now write here (place / modify / withdraw), so the same write throttle
  // the desk gets applies — a bidding window is exactly when someone would hammer it.
  (req, res, next) => (req.method === 'GET' ? next() : writeLimiter(req, res, next)),
  require('./routes/clientPortal'));

/* ---- API: authenticated, and every mount gated with requirePage ---- */
const api = express.Router();
api.use(apiLimiter, authMiddleware);
api.use(['/bids', '/issues', '/margin', '/allotment'], (req, res, next) =>
  (req.method === 'GET' ? next() : writeLimiter(req, res, next)));

api.get('/me', (req, res) => res.json({
  user: { id: req.user.id, email: req.user.email, role: req.user.role },
  permissions: req.user.permissions
}));

api.use('/settings',  require('./routes/settings'));
api.use('/dashboard', require('./routes/dashboard'));
api.use('/issues',    require('./routes/issues'));
api.use('/bids',      require('./routes/bids'));
api.use('/clients',   require('./routes/clients'));
api.use('/margin',    require('./routes/margin'));
api.use('/export',    require('./routes/export'));
api.use('/allotment', require('./routes/allotment'));
api.use('/audit',     require('./routes/audit'));
api.use('/circulars', require('./routes/circulars'));

app.use('/api', api);

/* ---- runtime config for the SPA ----
   Served as a script rather than inlined, because the CSP allows 'self' scripts
   only. Public values only: never put a secret here. */
app.get('/config.js', (req, res) => {
  const cfg = {
    OFS_PORTAL_URL: process.env.PORTAL_URL || '',
    OFS_APP_NAME: process.env.APP_NAME || 'ashika-ofs-app'
  };
  res.type('application/javascript').set('Cache-Control', 'no-store');
  res.send(Object.keys(cfg).map((k) => 'window.' + k + ' = ' + JSON.stringify(cfg[k]) + ';').join('\n'));
});

/* ---- two front ends, deliberately separate ----
   /      the client journey (public: anyone with a UCC can reach it)
   /backoffice  the OFS team's desk (portal SSO or a direct sign-in, ofs-desk grant)
   Separate directories so a client-facing page can never accidentally include a
   desk script, and so the desk can later be restricted by IP without touching
   the client side. */
/*
 * Caching: HTML is revalidated on every load, assets are cached but must revalidate.
 * Without this a deploy leaves a browser holding yesterday's index.html while the
 * server serves today's assets - the page renders unstyled and scriptless, with
 * every asset returning 200 to curl. Cost is one conditional request per load.
 */
const STATIC = {
  index: 'index.html',
  etag: true,
  setHeaders(res, filePath) {
    // The self-hosted Poppins files never change under a given name, so they get
    // the immutable year rather than a revalidation every five minutes on every
    // page view. Everything else keeps the short cache.
    if (/\.woff2?$/i.test(filePath)) {
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      return;
    }
    res.setHeader('Cache-Control', filePath.endsWith('.html')
      ? 'no-cache'                      // always revalidate the shell
      : 'public, max-age=300, must-revalidate');
  }
};
/* /desk moved to /backoffice. Old bookmarks, the portal's OFS link and any deployed
   copy of the SSO patch still point at it, so redirect rather than 404 someone
   mid-bidding-window. Keep this: a 301 is cached hard, so removing it later would
   strand anyone who has one. Logic in lib/legacyPath.js, where it is tested. */
const { DESK_RE, backofficeRedirect } = require('./lib/legacyPath');
app.get(DESK_RE, (req, res) => res.redirect(301, backofficeRedirect(req.originalUrl)));

/* The partner shell IS the back-office shell: the same directory, served under a
   second path. Not a copy - a copy is two screens that drift, and the whole point
   is that a branch sees what the desk sees for its own clients. The page decides
   from its own URL which API it talks to and which tabs exist; the SCOPE is decided
   on the server, in routes/clientPortal.js, and never here. */
app.use('/partner', express.static(path.join(__dirname, 'public', 'backoffice'), STATIC));
app.use('/shared', express.static(path.join(__dirname, 'public', 'shared'), STATIC));
app.use('/backoffice', express.static(path.join(__dirname, 'public', 'backoffice'), STATIC));
app.use('/', express.static(path.join(__dirname, 'public', 'client'), STATIC));

app.use((req, res) => res.status(404).json({ error: 'not_found' }));
app.use((err, req, res, next) => {           // eslint-disable-line no-unused-vars
  console.error('[error]', err.stack || err.message);
  // A 4xx raised deliberately carries a reason the desk can act on; only a 5xx is
  // reduced to 'server_error', because that one really is ours and not theirs.
  const status = err.status || 500;
  if (status < 500) {
    return res.status(status).json({
      error: err.code || 'request_rejected',
      message: err.message,
      symbols: err.symbols
    });
  }
  res.status(status).json({ error: 'server_error' });
});

const PORT = Number(process.env.PORT || 4011);
const HOST = process.env.HOST || '127.0.0.1';   // bound to localhost; nginx in front

async function start() {
  console.log('[boot] ofs db    :', ofsDb.label());
  console.log('[boot] ananta db :', ananta.label());
  console.log('[boot] env       :', process.env.NODE_ENV || '(unset)', TLS ? '· TLS' : '· plain http');

  // Test mode hands the OTP back in the API response, so anyone who knows a
  // client's mobile or email can sign in as them and read that client's real data.
  // Fine behind a restricted network, dangerous on an open one - say so every boot
  // rather than leaving it to whoever remembers what is in .env.
  /* Both doors, every boot, with the reason. "Still in test mode, why?" cost most
     of a go-live morning because the answer was in three places at once. */
  {
    const otpLib = require('./lib/otp');
    let cfg = null;
    try { cfg = await settings.all(); } catch (e) { /* the lines below still read env */ }
    console.log('[boot] client OTP :', otpLib.explainMode(cfg, 'otp_mode_client', 'OFS_OTP_TEST_MODE'));
    console.log('[boot] staff OTP  :', otpLib.explainMode(cfg, 'otp_mode_staff', 'OFS_STAFF_OTP_TEST_MODE'));
  }
  {
    // Every email carries this address — in the logo it fetches and the footer it
    // links to. Say so at boot rather than discovering it in a client's inbox.
    const brand = require('./lib/emailBranding');
    const bad = brand.appUrlProblem();
    console.log('[boot] email links:', brand.appUrl() + (bad ? '  <-- ' + bad : ''));
    if (bad) console.warn('[boot] set APP_URL in .env to the address clients use, then restart');
  }
  if (require('./lib/otp').testMode()) {
    console.warn('[boot] ***********************************************************');
    console.warn('[boot] OTP TEST MODE IS ON - the sign-in code is returned by the API');
    console.warn('[boot] anyone who knows a client mobile/email can sign in as them');
    console.warn('[boot] restrict network access while this is on; never use in production');
    console.warn('[boot] ***********************************************************');
  }
  try { console.log('[boot] pages registered:', (await registerPages()).join(', ')); }
  catch (e) {
    // Not fatal - the app still serves - but nobody can be granted the page, so
    // say so plainly rather than leaving a one-line warning to be scrolled past.
    console.error('[boot] PAGE REGISTRATION FAILED:', e.message);
    console.error('[boot] the desk will show "ofs-desk grant required" until this is fixed');
  }
  // A pull that was in flight when the app went down would otherwise block every
  // later one, so clear it before the scheduler's first tick.
  try {
    const reaped = await require('./lib/syncRunner').reapStale(15);
    if (reaped) console.warn('[boot] closed', reaped, 'interrupted exchange pull(s)');
  } catch (e) { console.warn('[boot] could not check exchange pulls:', e.message); }

  require('./lib/syncScheduler').start();

  app.listen(PORT, HOST, () => console.log(`[boot] ashika-ofs-app listening on ${HOST}:${PORT}`));
}

if (require.main === module) start();
module.exports = { app, start };
