// Cloudflare Worker entry point for the AI Risk Appetite app.
// Static files in /public (the app and /admin) are served by Cloudflare. Requests to /api/* come here.
// All the app logic is in lib/core (cloud-neutral); this file only connects it to Cloudflare:
//   identity  → lib/identity/cloudflare-access.js (Cloudflare Access sign-in)
//   storage   → lib/store/d1.js (Cloudflare D1); users from lib/identity/people.js when IDENTITY is bound
//   email     → Cloudflare Email Service binding EMAIL, only when NOTIFY_SENDING is "on" (off by default)
//   links     → the BOARD and ASSESSMENT service bindings or, on a platform without bindings, HTTPS with LINK_SECRET
//               (lib/platform/links.js)
// The same handler runs on Node with SQLite (src/node.js, lib/platform/node.js): env is the platform (development plan ID.3).
import { whoIs, handleAuth, gate, markDemo, demoViewer, viewerRefusal } from '../lib/identity/session.js';
import { serviceLink, handleLink } from '../lib/platform/links.js';
import { statusForService } from './status.js';
import { d1Store } from '../lib/store/d1.js';
import { identityUsers, withIdentity } from '../lib/identity/people.js';
import { handle, issuedCalibration, boardView, appetiteEvidence } from '../lib/core/api.js';
import { dueReminders, deliver } from '../lib/core/notify.js';

const json = (obj, status = 200) => new Response(JSON.stringify(obj), {
  status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
});

/** Returns a function that emails one message, or null while sending is switched off. */
function emailSender(env) {
  if (env.NOTIFY_SENDING !== 'on' || !env.EMAIL || !env.NOTIFY_FROM) return null;
  return m => env.EMAIL.send({ to: m.to, from: { email: env.NOTIFY_FROM, name: 'AI Risk Appetite' }, subject: m.subject, text: m.text });
}
const siteUrl = (env, request) => env.SITE_URL || (request ? new URL(request.url).origin : 'https://risk-appetite.triodian.com');

/** The issued calibration set for another Triodian app over a service binding (src/service.js; plan task 1B.4). */
export async function calibrationForService(env) {
  if (!env.DB) return { status: 503, body: { error: 'The database is not connected to the Risk Appetite app yet.' } };
  try { return await issuedCalibration(d1Store(env.DB)); }
  catch (e) { console.error(e); return { status: 500, body: { error: 'The Risk Appetite app hit an error reading the calibration set.' } }; }
}

/** Reads the board directions from the AI Board Direction app (task 3.5), through the BOARD service binding to its
 *  BoardService entrypoint. Null when this site has no binding: set-up then offers the file instead. */
function directionsReader(env) {
  const link = serviceLink(env, 'BOARD', ['directions']);
  if (!link || typeof link.directions !== 'function') return null;
  return async () => {
    let r;
    try { r = await link.directions(); }
    catch (e) { console.error(e); return { status: 503, error: 'The Board Direction app could not be reached through the BOARD service binding. Check that the binding names the Board Direction Worker deployed in this account.' }; }
    return r && r.status === 200 ? r.body : { status: (r && r.status) || 502, error: (r && r.body && r.body.error) || 'The Board Direction app gave no answer.' };
  };
}

/** Reads the in-use feed from the AI Use Assessment app (task 3.7), through the ASSESSMENT service binding to its
 *  AssessmentService entrypoint. Null when this site has no binding: decision 3 then offers the file instead. */
function feedbackReader(env) {
  const link = serviceLink(env, 'ASSESSMENT', ['feedback', 'evidence']);
  if (!link || typeof link.feedback !== 'function') return null;
  return async () => {
    let r;
    try { r = await link.feedback(); }
    catch (e) { console.error(e); return { status: 503, error: 'The Use Assessment app could not be reached through the ASSESSMENT service binding. Check that the binding names the Use Assessment Worker deployed in this account.' }; }
    return r && r.status === 200 ? r.body : { status: (r && r.status) || 502, error: (r && r.body && r.body.error) || 'The Use Assessment app gave no answer.' };
  };
}

/** Reads the AI Use Assessment's artefacts for the evidence index (task R.2), through the ASSESSMENT binding. */
function assessmentEvidenceReader(env) {
  const link = serviceLink(env, 'ASSESSMENT', ['feedback', 'evidence']);
  if (!link) return null;
  return async () => {
    let r;
    try { r = await link.evidence(); }
    catch (e) { console.error(e); return { status: 503, error: 'the Use Assessment app could not be reached through the ASSESSMENT service binding, or its version does not list artefacts yet.' }; }
    return r && r.status === 200 ? r.body : { status: (r && r.status) || 502, error: (r && r.body && r.body.error) || 'the Use Assessment app gave no answer.' };
  };
}

/** The artefacts for the APRA letter evidence index, for the AI Board Direction app over a service binding (task R.2). */
export async function evidenceForService(env) {
  if (!env.DB) return { status: 503, body: { error: 'The database is not connected to the Risk Appetite app yet.' } };
  try { return await appetiteEvidence(d1Store(env.DB), assessmentEvidenceReader(env)); }
  catch (e) { console.error(e); return { status: 500, body: { error: 'The Risk Appetite app hit an error listing its artefacts.' } }; }
}

/** The board view for another Triodian app over a service binding (src/service.js; plan task 3.6). */
export async function boardViewForService(env) {
  if (!env.DB) return { status: 503, body: { error: 'The database is not connected to the Risk Appetite app yet.' } };
  try { return await boardView(d1Store(env.DB)); }
  catch (e) { console.error(e); return { status: 500, body: { error: 'The Risk Appetite app hit an error reading the board view.' } }; }
}

/** What the other apps may read from this one over a link (the service entrypoints in src/service.js and
 *  src/status-service.js on Cloudflare; /api/link/<method> with LINK_SECRET elsewhere, lib/platform/links.js). */
export const LINK_METHODS = { calibrationSet: calibrationForService, boardView: boardViewForService, evidence: evidenceForService, status: async env => ({ status: 200, body: await statusForService(env) }) };

/** DEMO ADDITION: emails in DEMO_ADMINS (comma-separated) are made administrators when they sign in. */
const demoAdmins = env => String(env.DEMO_ADMINS || '').split(',').map(e => e.trim().toLowerCase()).filter(Boolean);

/** The app's store. With the IDENTITY binding (the suite's shared identity database, plan task 1B.2) its users and their
 *  roles come from there, so a person is added once for the suite; everything else stays in this app's own database. */
const APP_ID = 'risk-appetite';
const storeFor = env => withIdentity(d1Store(env.DB), env.IDENTITY ? identityUsers(env.IDENTITY, APP_ID, env.DB) : null);

/** The commit this Worker was deployed from (APP_COMMIT, set by the gated workflow's deploy step), on every response
 *  as X-Triodian-Release and at /api/version, so a test can attest the deployed revision rather than infer it
 *  (penetration retest 16 Nov 2026: "live authentication results alone do not establish that the fixes are deployed";
 *  development plan P.14). The repositories are public, so the commit is not a secret. */
export const release = env => String((env && env.APP_COMMIT) || '').trim() || 'unknown';
const withRelease = (res, env) => { try { const r = new Response(res.body, res); r.headers.set('X-Triodian-Release', release(env)); return r; } catch (e) { return res; } };

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === '/api/version' && request.method === 'GET') return withRelease(json({ app: APP_ID, commit: release(env), site: env.SITE_LABEL || '' }), env);
    return withRelease(await this.app(request, env, ctx), env);
  },
  async app(request, env, ctx) {
    const url = new URL(request.url);
    // Sign-in: /login (a static page), /auth/* (lib/identity/session.js). Pages need a session; assets do not.
    if (url.pathname.startsWith('/auth/')) return (await handleAuth(request, env)) || new Response('Not found', { status: 404 });
    if (!url.pathname.startsWith('/api/')) return (await gate(request, env)) || markDemo(await env.ASSETS.fetch(request), env);
    // Another app of the suite, over HTTPS with the deployment's LINK_SECRET (only where there are no service bindings).
    const link = await handleLink(request, env, LINK_METHODS);
    if (link) return link;

    const who = await whoIs(request, env);
    // The open demo is view-only: a viewer changes nothing, sees no administration and causes no email.
    const refused = await viewerRefusal(request, env);
    if (refused) return refused;
    const viewer = await demoViewer(request, env);
    if (!env.DB && (who.email || who.service)) return json({ error: 'The database is not connected to this site yet.' }, 503);
    // The AI Use Assessment app's service token may read the issued calibration set, and nothing else. Kept for one release
    // while the service binding (src/service.js) takes over; then this path and CALIBRATION_CLIENT_ID can go.
    // CALIBRATION_CLIENT_ID is that token's Client ID. Add it as a secret on this Worker (secrets survive deploys).
    if (who.service) {
      if (request.method !== 'GET' || url.pathname !== '/api/calibration-set') return json({ error: 'This service token may only read the calibration set.' }, 403);
      if (!env.CALIBRATION_CLIENT_ID || who.service !== env.CALIBRATION_CLIENT_ID) return json({ error: 'This service token is not allowed to read the calibration set. Set CALIBRATION_CLIENT_ID on the Risk Appetite Worker to its Client ID.' }, 403);
      const r = await issuedCalibration(d1Store(env.DB));
      return json(r.body, r.status);
    }
    if (!who.email) return json({ error: who.error }, who.status || 401);

    try {
      const r = await handle({
        method: request.method, path: url.pathname, email: who.email, text: () => request.text(),
        demoAdmins: viewer ? [] : demoAdmins(env),
        firstAdmins: String(env.FIRST_ADMINS || '').split(',').map(e => e.trim().toLowerCase()).filter(Boolean),
        site: env.SITE_LABEL || '', origin: siteUrl(env, request), sender: viewer ? null : emailSender(env), defer: p => ctx.waitUntil(p),
        // The jurisdiction and sector this deployment starts in (set at install); a new engagement starts on their pack.
        defaults: { jurisdiction: String(env.DEFAULT_JURISDICTION || 'AU').toUpperCase(), sector: env.DEFAULT_SECTOR || '' },
        readDirections: directionsReader(env), readFeedback: feedbackReader(env),
      }, storeFor(env));
      return json(r.body, r.status);
    } catch (e) {
      console.error(e);
      return json({ error: 'The server hit an error. Try again.' }, 500);
    }
  },

  // Daily: remind people about "not set" positions that are due soon or overdue.
  async scheduled(event, env, ctx) {
    if (!env.DB) return;
    const store = storeFor(env);
    ctx.waitUntil((async () => {
      await store.init();
      const e = await store.getEngagement(); if (!e) return;
      const today = new Intl.DateTimeFormat('en-CA', { timeZone: env.REMINDER_TZ || 'Australia/Brisbane' }).format(new Date());
      await deliver(dueReminders(e.data, await store.listUsers(), today, siteUrl(env)), store, emailSender(env), new Date().toISOString());
    })());
  },
};
