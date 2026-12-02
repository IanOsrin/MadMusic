// Auth + access-token flow for the mobile app.

import { elements, state } from './state.js?v=61';
import { showToast } from './util.js?v=61';

export function logout() {
      localStorage.removeItem('mass_access_token');
      localStorage.removeItem('mass_token_info');
      localStorage.removeItem('mass_token_email');
      state.currentUser = null;
      state.playlists = [];
      updateAuthUI();
      showToast('Logged out');
      window.location.reload();
    }

export function updateAuthUI() {
      const tokenStatus = document.getElementById('token-status');
      const tokenEmail = document.getElementById('token-email');
      const tokenExpiry = document.getElementById('token-expiry');

      // Trial CTA only makes sense while logged out
      const trialBtn = document.getElementById('trial-btn');
      if (trialBtn) trialBtn.style.display = state.currentUser ? 'none' : '';

      // …and account deletion only while logged in. A guest has no account, so
      // offering to delete one would be a dead end (and the endpoint refuses).
      const deleteBtn = document.getElementById('delete-account-btn');
      if (deleteBtn) deleteBtn.hidden = !state.currentUser;

      if (state.currentUser) {
        if (tokenEmail) tokenEmail.textContent = state.currentUser.email || '';
        if (tokenStatus) tokenStatus.textContent = 'Access Active';

        // Show expiry info
        if (tokenExpiry && state.currentUser.expirationDate) {
          const expDate = new Date(state.currentUser.expirationDate);
          const now = new Date();
          if (isNaN(expDate.getTime())) {
            tokenExpiry.textContent = '';
          } else {
            const hoursLeft = (expDate - now) / (1000 * 60 * 60);
            const daysLeft = Math.ceil(hoursLeft / 24);
            if (hoursLeft < 1) tokenExpiry.textContent = 'Token expired';
            else if (hoursLeft < 24) tokenExpiry.textContent = `Expires in ${Math.floor(hoursLeft)} hour${Math.floor(hoursLeft) !== 1 ? 's' : ''}`;
            else tokenExpiry.textContent = `Expires in ${daysLeft} day${daysLeft !== 1 ? 's' : ''}`;
          }
        } else if (tokenExpiry) {
          tokenExpiry.textContent = state.currentUser.tokenType === 'unlimited' ? 'Unlimited access' : '';
        }

        elements.userBadge.textContent = state.currentUser.email ? state.currentUser.email.split('@')[0] : 'Active';
      } else {
        if (tokenStatus) tokenStatus.textContent = 'No access token';
        if (tokenEmail) tokenEmail.textContent = '';
        if (tokenExpiry) tokenExpiry.textContent = '';
        elements.userBadge.textContent = 'Guest';
      }
    }

// ── Is the saved code still good? (2026-09-29) ─────────────────────────────────
// The app used to trust whatever code was saved on the phone: an EXPIRED code still read "Active",
// music played, and only account features refused it — Maddie told a subscriber "I chat with
// subscribers". Now, once per start, the server is asked (/api/access/check: the plain token
// check, no 3-device session logic). A good answer fills in the email and expiry; a definite "no"
// (expired / switched off / unknown) is said plainly with a way to enter a new code. Anything
// else (offline, server busy) changes nothing — nobody is logged out by a hiccup.
export async function checkStoredCode() {
  if (!localStorage.getItem('mass_access_token')) return;
  let res, data = {};
  try {
    res = await fetch('/api/access/check');
    data = await res.json().catch(() => ({}));
  } catch { return; }
  if (res.ok && data.valid) {
    if (data.email) localStorage.setItem('mass_token_email', data.email);
    state.currentUser = { ...(state.currentUser || {}), email: data.email || state.currentUser?.email || '', expirationDate: data.expirationDate || null, tokenType: data.type };
    updateAuthUI();
    return;
  }
  // Only a definite verdict from the server (expired / switched off / no such code) — an outage
  // or a busy server must never tell a paying listener their code has stopped working.
  if (res.status === 403 && data.definitive === true) showCodeProblem(String(data.reason || ''));
}

export function showCodeProblem(reason = '') {
  document.getElementById('code-problem')?.remove();
  const expired = /expired/i.test(reason);
  const wrap = document.createElement('div');
  wrap.id = 'code-problem';
  wrap.className = 'guest-paywall show';
  wrap.innerHTML = `
    <div class="guest-paywall-card">
      <button type="button" class="guest-paywall-close" aria-label="Close">&times;</button>
      <div class="guest-paywall-icon">🔑</div>
      <h3>${expired ? 'Your access code has expired' : 'This access code isn’t working'}</h3>
      <p>${expired
        ? 'The code saved on this device has run out. Enter your current code to carry on listening.'
        : 'The code saved on this device isn’t accepted any more. Enter your current code to carry on listening.'}</p>
      <button type="button" class="btn btn-primary" data-act="enter">Enter access code</button>
      ${isNativeApp() ? '' : '<button type="button" class="btn btn-secondary" data-act="buy">See plans</button>'}
      <button type="button" class="sheet-help-link" data-act="help">Having trouble? Contact us</button>
    </div>`;
  document.body.appendChild(wrap);
  const close = () => wrap.remove();
  wrap.querySelector('.guest-paywall-close').addEventListener('click', close);
  wrap.addEventListener('click', (e) => { if (e.target === wrap) close(); });
  wrap.querySelector('[data-act="enter"]').addEventListener('click', () => { close(); setAccessToken(); });
  wrap.querySelector('[data-act="buy"]')?.addEventListener('click', () => { close(); buyAccess(); });
  wrap.querySelector('[data-act="help"]').addEventListener('click', () => { close(); showContactSheet(); });
}

// A one-field bottom sheet instead of window.prompt(): in-app browsers (WhatsApp, Facebook,
// Instagram) silently block prompt(), and switching to the mail app dismisses it — both left
// people unable to sign up. Resolves with the trimmed value, or null if closed.
function askSheet({ icon, title, text, type = 'text', placeholder = '', button, autocomplete = 'off' }) {
  return new Promise((resolve) => {
    document.getElementById('ask-sheet')?.remove();
    const wrap = document.createElement('div');
    wrap.id = 'ask-sheet';
    wrap.className = 'guest-paywall show';
    wrap.innerHTML = `
      <form class="guest-paywall-card" novalidate>
        <button type="button" class="guest-paywall-close" aria-label="Close">&times;</button>
        <div class="guest-paywall-icon">${icon}</div>
        <h3>${title}</h3>
        <p>${text}</p>
        <input class="ask-sheet-input" type="${type}" placeholder="${placeholder}" autocomplete="${autocomplete}"
               ${type === 'email' ? 'inputmode="email" autocapitalize="off"' : 'autocapitalize="characters"'} spellcheck="false">
        <p class="ask-sheet-error" hidden></p>
        <button type="submit" class="btn btn-primary">${button}</button>
        <button type="button" class="sheet-help-link">Having trouble? Contact us</button>
      </form>`;
    document.body.appendChild(wrap);
    const input = wrap.querySelector('input');
    const done = (v) => { wrap.remove(); resolve(v); };
    wrap.querySelector('.guest-paywall-close').addEventListener('click', () => done(null));
    wrap.addEventListener('click', (e) => { if (e.target === wrap) done(null); });
    wrap.querySelector('.sheet-help-link').addEventListener('click', () => { done(null); showContactSheet(); });
    wrap.querySelector('form').addEventListener('submit', (e) => {
      e.preventDefault();
      const v = input.value.trim();
      const err = wrap.querySelector('.ask-sheet-error');
      if (!v || (type === 'email' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v))) {
        err.textContent = type === 'email' ? 'Please enter a valid email address' : 'Please enter your code';
        err.hidden = false;
        input.focus();
        return;
      }
      done(v);
    });
    setTimeout(() => input.focus(), 50);
  });
}

// "Contact us" — a short form that emails MAD support (server: routes/contact.js; the
// support inbox gets it, with Ian as a silent BCC). The access code and device ride along
// via the fetch interceptor and User-Agent, so nobody has to explain them.
export function showContactSheet() {
  document.getElementById('contact-sheet')?.remove();
  const wrap = document.createElement('div');
  wrap.id = 'contact-sheet';
  wrap.className = 'guest-paywall show';
  const known = localStorage.getItem('mass_token_email') || '';
  wrap.innerHTML = `
    <form class="guest-paywall-card" novalidate>
      <button type="button" class="guest-paywall-close" aria-label="Close">&times;</button>
      <div class="guest-paywall-icon">💬</div>
      <h3>Contact us</h3>
      <p>Tell us what’s wrong and we’ll get back to you by email.</p>
      <input class="ask-sheet-input" type="email" name="email" placeholder="Your email address" autocomplete="email" inputmode="email" autocapitalize="off" spellcheck="false">
      <textarea class="ask-sheet-input contact-message" name="message" rows="4" maxlength="3000" placeholder="How can we help?"></textarea>
      <input type="text" name="website" tabindex="-1" autocomplete="off" aria-hidden="true" style="position:absolute;left:-9999px;height:0;width:0;opacity:0">
      <p class="ask-sheet-error" hidden></p>
      <button type="submit" class="btn btn-primary">Send message</button>
    </form>`;
  document.body.appendChild(wrap);
  const form = wrap.querySelector('form');
  form.email.value = known;
  const close = () => wrap.remove();
  wrap.querySelector('.guest-paywall-close').addEventListener('click', close);
  wrap.addEventListener('click', (e) => { if (e.target === wrap) close(); });
  const err = wrap.querySelector('.ask-sheet-error');
  const fail = (msg, field) => { err.textContent = msg; err.hidden = false; field?.focus(); };
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const email = form.email.value.trim(), message = form.message.value.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return fail('Please enter a valid email address so we can reply.', form.email);
    if (message.length < 3) return fail('Please tell us what’s wrong.', form.message);
    const btn = form.querySelector('button[type="submit"]');
    btn.disabled = true; btn.textContent = 'Sending…'; err.hidden = true;
    try {
      const r = await fetch('/api/contact', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, message, website: form.website.value, page: location.pathname + location.hash }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d.ok) throw new Error(d.error || 'We couldn’t send your message. Please try again.');
      form.innerHTML = `<div class="guest-paywall-icon">✅</div><h3>Message sent</h3>
        <p>Thanks — we’ll reply to ${email.replace(/[&<>"']/g, '')} as soon as we can.</p>
        <button type="button" class="btn btn-primary">Done</button>`;
      form.querySelector('button').addEventListener('click', close);
    } catch (ex) {
      btn.disabled = false; btn.textContent = 'Send message';
      fail(ex.message);
    }
  });
  setTimeout(() => (known ? form.message : form.email).focus(), 50);
}

export async function setAccessToken() {
      const token = await askSheet({
        icon: '🔑', title: 'Enter your access code',
        text: 'The code from your MAD email — it looks like MASS-XXX-XXX.',
        placeholder: 'MASS-XXX-XXX', button: 'Start listening',
      });
      if (token) {
        localStorage.setItem('mass_access_token', token.toUpperCase());
        showToast('Access code saved! Reloading...', 'success');
        setTimeout(() => window.location.reload(), 1000);
      }
    }

// 7-day free trial — same endpoint the desktop gate uses. The server enforces
// one trial per email (409 with a friendly message on repeats). Straight on
// (2026-09-26): the response carries the code, so we sign in at once; the
// trial email's Confirm button keeps it running the full 7 days.
export async function startTrial() {
      const email = await askSheet({
        icon: '🎧', title: 'Start your free 7-day trial',
        text: 'No payment needed. Enter your email and you’re straight in.',
        type: 'email', placeholder: 'you@example.com', button: 'Start listening', autocomplete: 'email',
      });
      if (!email) return;
      document.getElementById('guest-paywall')?.classList.remove('show');

      showToast('Starting your trial…', 'success');

      // Funnel attribution: credit the taster link that brought this visitor.
      let via = null;
      try { via = JSON.parse(sessionStorage.getItem('mad_taster') || 'null'); } catch (e) {}

      try {
        const response = await fetch('/api/payments/trial', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(via ? { email: email.trim(), via } : { email: email.trim() })
        });

        const data = await response.json();

        if (response.ok && data.ok && data.token) {
          // Straight on: signed in now; the email's Confirm button keeps all 7 days.
          try { window.umami && window.umami.track('trial-start', via || {}); } catch (e) {}
          localStorage.setItem('mass_access_token', String(data.token).trim().toUpperCase());
          localStorage.setItem('mass_token_email', email.trim().toLowerCase());
          showToast('You’re in! Confirm the email we sent to keep all 7 days.', 'success');
          setTimeout(() => window.location.reload(), 2200);
        } else if (response.ok && data.ok && data.sent) {
          // Abuse fix 2026-08-27: the token arrives ONLY by email now — a
          // trial needs a mailbox you control. Point them at their inbox,
          // then open the token prompt so it's one paste away.
          try { window.umami && window.umami.track('trial-start', via || {}); } catch (e) {}
          localStorage.setItem('mass_token_email', email.trim().toLowerCase());
          alert(`We've emailed your trial token to ${email.trim()}.\n\nCheck your inbox (and spam), then enter the token to start listening.`);
          setAccessToken();
        } else if (response.status === 409) {
          // This email already had a free code — they may simply need their code again.
          showToast('This email has already had its free access. Enter your code, or buy access.', 'error');
          setTimeout(() => setAccessToken(), 600);
        } else {
          showToast(data.error || 'Could not start the trial. Please try again.', 'error');
        }
      } catch (err) {
        console.error('[Mobile] Trial error:', err);
        showToast('Trial service unavailable', 'error');
      }
    }

// ── Guest preview mode (2026-07-05) ─────────────────────────────────────────
// When the server stamps window.__GUEST_PREVIEW=true, a visitor with no token
// browses the app freely: rails load from public endpoints, every play is the
// server-clipped 30 s preview (see player.js playTrack), and this dismissible
// paywall sheet pops every 5 minutes instead of the blocking key screen.
const GUEST_POPUP_INTERVAL_MS = 5 * 60 * 1000;

// True when this page is running inside the Capacitor native shell (the app
// loads the live site; Capacitor injects window.Capacitor). Google Play's
// payments policy allows NO non-Play purchase flow in the app, so every Buy
// Access surface is suppressed in native — Play Billing (RevenueCat) replaces
// them in a later release. Belt (hidden UI) and braces (refused code path).
export const isNativeApp = () =>
  !!(window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform());

// ── Account deletion (Apple Guideline 5.1.1(v)) ──────────────────────────────
// An app that creates accounts must let people delete them from inside the app;
// a support address does not satisfy it, and neither does signing out. So this
// ships on the web too — one page, one behaviour, and the native shells inherit
// it the way they inherit everything else.
//
// Two taps, never one. The first shows what is actually about to go, counted
// from the server rather than promised in the abstract, and says plainly what
// is kept and why. Nothing is destroyed until the second.

export async function deleteAccountFlow() {
  if (!localStorage.getItem('mass_access_token')) {
    showToast('You are not signed in', 'error');
    return;
  }

  const overlay = document.getElementById('modal-overlay');
  const sheet   = document.getElementById('bottom-sheet');
  if (!overlay || !sheet) return;

  const show = (html) => {
    sheet.innerHTML = html;
    overlay.classList.add('show');
  };
  const close = () => (window.closeModal ? window.closeModal() : overlay.classList.remove('show'));

  show('<div class="bottom-sheet-header">Delete account</div>' +
       '<div class="empty-state"><p>Checking your account…</p></div>');

  let account;
  try {
    const res  = await fetch('/api/account');
    const data = await res.json();
    if (!data.ok) throw new Error(data.error || 'lookup failed');
    account = data.account;
  } catch {
    show('<div class="bottom-sheet-header">Delete account</div>' +
         '<div class="empty-state"><div class="empty-icon">⚠️</div>' +
         '<p>We could not reach your account just now. Please try again.</p></div>' +
         '<button class="btn btn-secondary" style="width:100%;margin-top:16px;" id="del-cancel">Close</button>');
    document.getElementById('del-cancel').addEventListener('click', close);
    return;
  }

  const line = (n, one, many) => (n ? `<li>${n} ${n === 1 ? one : many}</li>` : '');
  const goes = [
    line(account.tokens, 'access token', 'access tokens'),
    line(account.playlists, 'playlist', 'playlists'),
    line(account.library, 'saved library', 'saved library records'),
  ].join('') || '<li>your access</li>';

  show(`
    <div class="bottom-sheet-header">Delete account</div>
    <div style="padding:0 4px 4px;">
      <p style="margin:0 0 12px;">This permanently deletes${account.email ? ` <strong>${account.email}</strong>` : ' your account'} and cannot be undone.</p>
      <p style="margin:0 0 6px;color:var(--text-secondary);font-size:14px;">We will delete:</p>
      <ul style="margin:0 0 12px 18px;padding:0;color:var(--text-secondary);font-size:14px;">${goes}</ul>
      <p style="margin:0 0 16px;color:var(--text-muted);font-size:13px;">
        Your listening history is anonymised. Purchase receipts are kept as financial records.
        You will not be able to start another free trial with this email address.
      </p>
      <button class="btn btn-secondary" style="width:100%;margin-bottom:8px;" id="del-cancel">Keep my account</button>
      <button class="btn btn-primary" style="width:100%;background:var(--error);color:#fff;" id="del-confirm">Delete permanently</button>
    </div>`);

  document.getElementById('del-cancel').addEventListener('click', close);
  document.getElementById('del-confirm').addEventListener('click', async () => {
    const btn = document.getElementById('del-confirm');
    btn.disabled = true;
    btn.textContent = 'Deleting…';
    try {
      const res  = await fetch('/api/account/delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirm: 'DELETE' }),
      });
      const data = await res.json();
      if (!data.ok) throw new Error(data.error || 'deletion failed');
      // Local state must go too, or the next launch reads a token the server
      // has already destroyed and shows a confusing "invalid token" screen.
      localStorage.removeItem('mass_access_token');
      localStorage.removeItem('mass_token_info');
      localStorage.removeItem('mass_token_email');
      state.currentUser = null;
      state.playlists   = [];
      show('<div class="bottom-sheet-header">Account deleted</div>' +
           '<div class="empty-state"><div class="empty-icon">✓</div>' +
           '<p>Your account has been deleted. Thanks for listening.</p></div>');
      setTimeout(() => window.location.reload(), 2500);
    } catch (err) {
      btn.disabled = false;
      btn.textContent = 'Delete permanently';
      showToast(err.message || 'Could not delete your account', 'error');
    }
  });
}

function injectGuestPaywall() {
  if (document.getElementById('guest-paywall')) return;

  const overlay = document.createElement('div');
  overlay.id = 'guest-paywall';
  overlay.className = 'guest-paywall';
  overlay.innerHTML = `
    <div class="guest-paywall-card">
      <button type="button" class="guest-paywall-close" id="guest-paywall-close" aria-label="Close and keep browsing">&times;</button>
      <div class="guest-paywall-icon">🎧</div>
      <h3>Enjoying the music?</h3>
      <p>You're in preview mode — 30 second clips. Get full access to every track.</p>
      <button class="btn btn-primary" id="guest-paywall-trial">Start 7-Day Free Trial</button>
      ${isNativeApp() ? '' : '<button class="btn btn-secondary" id="guest-paywall-buy">Buy Access</button>'}
      <button class="btn btn-secondary" id="guest-paywall-token">Enter Access Token</button>
      <button type="button" class="sheet-help-link" id="guest-paywall-help">Having trouble? Contact us</button>
    </div>`;
  document.body.appendChild(overlay);

  document.getElementById('guest-paywall-close').addEventListener('click', hideGuestPaywall);
  document.getElementById('guest-paywall-trial').addEventListener('click', startTrial);
  document.getElementById('guest-paywall-buy')?.addEventListener('click', buyAccess);
  document.getElementById('guest-paywall-token').addEventListener('click', setAccessToken);
  document.getElementById('guest-paywall-help').addEventListener('click', () => { hideGuestPaywall(); showContactSheet(); });
  // Tapping the dimmed backdrop also just closes it — exploring stays easy.
  overlay.addEventListener('click', (e) => { if (e.target === overlay) hideGuestPaywall(); });

  // Persistent subscribe pill so a convinced guest never has to wait for
  // the 5-minute popup.
  const pill = document.createElement('div');
  pill.id = 'guest-pill';
  pill.className = 'guest-pill';
  pill.setAttribute('role', 'button');
  // In the store apps nothing can be bought, so "Subscribe" would read as a nudge to pay
  // elsewhere (Apple 3.1.1 / Play payments policy). There the pill offers what the sheet can
  // actually do: the free trial.
  pill.innerHTML = `Preview mode &middot; <strong>${isNativeApp() ? 'Free trial' : 'Subscribe'}</strong>`;
  pill.addEventListener('click', showGuestPaywall);
  document.body.appendChild(pill);
}

export function showGuestPaywall() {
  const el = document.getElementById('guest-paywall');
  if (el) el.classList.add('show');
}

function hideGuestPaywall() {
  const el = document.getElementById('guest-paywall');
  if (el) el.classList.remove('show');
}

export function enterGuestMode() {
  console.log('[Mobile] Guest preview mode active — browsing without a token');
  window.__GUEST = true;
  document.body.classList.add('guest-mode');
  state.currentUser = null;
  updateAuthUI();
  injectGuestPaywall();
  // The 5-minute subscribe popup. The interval keeps ticking: closing the
  // sheet just resumes browsing until the next tick.
  setInterval(() => {
    const el = document.getElementById('guest-paywall');
    if (el && !el.classList.contains('show')) showGuestPaywall();
  }, GUEST_POPUP_INTERVAL_MS);
}

// The plan list comes from our own server, not a user, but it is still
// interpolated into innerHTML — escape it rather than rely on that staying true.
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/**
 * Buy access — pick a plan, then check out.
 *
 * Mobile used to hardcode plan:'7-day' and never call /api/payments/plans, so
 * the 1-day and 30-day passes were unreachable on the platform that carries
 * most of the traffic — including any price change, which reached desktop only.
 * The plans come from the server so there is still exactly one source of truth
 * (PAYSTACK_PLANS in lib/paystack.js).
 */
// `pick` (a plan id, or 'sub' for the monthly subscription) arrives when the listener already chose
// a price on the welcome's offer slide: that row is marked and a Continue button pays for it, so
// they only type their email.
export async function buyAccess({ pick = '' } = {}) {
  // Play/App Store policy: no external purchase channel inside the wrapper,
  // and naming one is itself a violation — so the wording stays neutral.
  if (isNativeApp()) {
    showToast('Purchases are not available in this app', 'error');
    return;
  }

  let plans = [];
  try {
    const res  = await fetch('/api/payments/plans');
    const data = await res.json();
    if (res.ok && Array.isArray(data.plans)) plans = data.plans;
    // Outside Africa the server prices in US dollars and withholds rand (lib/geo.js).
    window.__RAND_ALLOWED = data.randAllowed !== false;
  } catch { /* fall through to the fallback below */ }

  // Never block a sale on a failed lookup: offer the 30-day pass (the only pass since 2026-12-01).
  if (!plans.length) {
    plans = [{ id: '30-day', label: '30 Day Access', days: 30, display: 'R29.99', amount: 2999 }];
  }

  // The monthly subscription (desktop had it; phones only offered passes until 2026-09-27).
  // Optional: if the lookup fails the passes still show.
  let monthly = null;
  try {
    const res  = await fetch('/api/payments/subscription-plan');
    const data = await res.json();
    if (res.ok && data.plan?.code) monthly = data.plan;
  } catch { /* passes only */ }

  showPlanPicker(plans, monthly, pick);
}

function closePlanPicker() {
  document.getElementById('plan-picker')?.remove();
}

// PAYMENT_GATEWAY=choice (window.__PAY_CHOICE): tapping a plan only picks it, and two buttons pay —
// "Pay in Rand" (Paystack) and "Pay in Your Choice of Currency" (Stripe). Stripe refuses tiny charges,
// so its button rests for anything under __PAY_CHOICE.stripeMinCents.
const PLAN_PAY_CHOICE_HTML = `
  <div class="pay-choice" id="plan-pay-choice" role="group" aria-label="How would you like to pay?">
    <button type="button" class="pay-choice-btn pay-choice-rand" data-gateway="paystack">
      <span class="pay-choice-glyph" aria-hidden="true">R</span>
      <span class="pay-choice-text">
        <span class="pay-choice-title">Pay in Rand</span>
        <span class="pay-choice-sub">SA cards &amp; more &middot; Paystack</span>
      </span>
      <span class="pay-choice-arrow" aria-hidden="true">&rarr;</span>
    </button>
    <button type="button" class="pay-choice-btn pay-choice-fx" data-gateway="stripe">
      <span class="pay-choice-glyph" aria-hidden="true">$&thinsp;&euro;</span>
      <span class="pay-choice-text">
        <span class="pay-choice-title">Pay in US Dollars or Euro</span>
        <span class="pay-choice-sub" data-fx-sub>Cards worldwide &middot; Stripe</span>
      </span>
      <span class="pay-choice-arrow" aria-hidden="true">&rarr;</span>
    </button>
  </div>`;

function showPlanPicker(plans, monthly = null, pick = '') {
  closePlanPicker();
  const choice = window.__PAY_CHOICE || null;
  const picked = pick === 'sub' ? (monthly ? 'sub' : '') : (plans.some((p) => p.id === pick) ? pick : '');
  const overlay = document.createElement('div');
  overlay.id = 'plan-picker';
  overlay.className = 'guest-paywall show';   // same bottom sheet as the paywall
  overlay.innerHTML = `
    <div class="guest-paywall-card">
      <button type="button" class="guest-paywall-close" id="plan-picker-close" aria-label="Close">&times;</button>
      <div class="guest-paywall-icon">🎟️</div>
      <h3>Choose your access</h3>
      <p>Unlimited streaming. Subscribe monthly, or buy a 30-day pass — paid once, no card stored.</p>
      <div class="plan-list">
        ${monthly ? `
          <button type="button" class="plan-row plan-row-best${picked === 'sub' ? ' plan-row-picked' : ''}" data-sub="1">
            <span class="plan-row-main">
              <span class="plan-row-name">${esc(monthly.label || 'Monthly Subscription')}</span>
              <span class="plan-row-sub">Renews every month</span>
            </span>
            <span class="plan-row-price">${esc(monthly.display || 'Monthly')}</span>
          </button>` : ''}
        ${plans.map((p, i) => `
          <button type="button" class="plan-row${!monthly && i === plans.length - 1 ? ' plan-row-best' : ''}${picked === p.id ? ' plan-row-picked' : ''}" data-plan="${esc(p.id)}">
            <span class="plan-row-main">
              <span class="plan-row-name">${esc(p.label)}</span>
              <span class="plan-row-sub">${p.days} ${p.days === 1 ? 'day' : 'days'} of unlimited streaming · pay once</span>
            </span>
            <span class="plan-row-price">${esc(p.display)}</span>
          </button>`).join('')}
      </div>
      <label class="plan-email-label" for="plan-email">Where should we send your access code?</label>
      <input type="email" id="plan-email" class="plan-email" inputmode="email" autocomplete="email"
             autocapitalize="off" spellcheck="false" placeholder="you@example.com">
      ${choice ? PLAN_PAY_CHOICE_HTML
        : picked ? '<button type="button" class="plan-continue" id="plan-continue">Continue to payment</button>' : ''}
      <div class="plan-picker-status" id="plan-picker-status"></div>
    </div>`;
  document.body.appendChild(overlay);

  overlay.addEventListener('click', (e) => { if (e.target === overlay) closePlanPicker(); });
  document.getElementById('plan-picker-close').addEventListener('click', closePlanPicker);
  // Rand is for Africa (2026-12-01): elsewhere only "Pay in US Dollars or Euro" shows.
  if (choice && window.__RAND_ALLOWED === false) {
    const rand = overlay.querySelector('.pay-choice-rand');
    if (rand) { rand.style.display = 'none'; rand.closest('.pay-choice').style.gridTemplateColumns = '1fr'; }
  }
  if (choice) {
    let current = picked;   // 'sub', a plan id, or '' (nothing picked yet)
    const min = Number(choice.stripeMinCents) || 0;
    const update = () => {
      for (const row of overlay.querySelectorAll('.plan-row')) {
        row.classList.toggle('plan-row-picked', (row.dataset.sub === '1' ? 'sub' : row.dataset.plan) === current);
      }
      // The pass and the monthly plan have their own US-dollar price on Stripe (lib/stripe.js).
      const usd = choice.usd || {};
      const usdCents = current === 'sub' ? usd.monthly : usd[current];
      const amount = (current === 'sub' || usdCents) ? Infinity : Number(plans.find((p) => p.id === current)?.amount ?? Infinity);
      const rand = overlay.querySelector('.pay-choice-rand');
      const fx = overlay.querySelector('.pay-choice-fx');
      rand.disabled = !current;
      fx.disabled = !current || amount < min;
      fx.querySelector('[data-fx-sub]').textContent = current && amount < min
        ? `From R${(min / 100).toFixed(2)} · use Pay in Rand for this one`
        : (current && usdCents ? `$${(usdCents / 100).toFixed(2)}${current === 'sub' ? ' a month' : ''} · cards worldwide · Stripe` : 'Cards worldwide · Stripe');
    };
    window._updatePlanPayChoice = update;
    for (const row of overlay.querySelectorAll('.plan-row')) {
      row.addEventListener('click', () => {
        current = row.dataset.sub === '1' ? 'sub' : row.dataset.plan;
        const status = document.getElementById('plan-picker-status');
        if (status) status.textContent = '';
        update();
      });
    }
    for (const btn of overlay.querySelectorAll('.pay-choice-btn')) {
      btn.addEventListener('click', () => {
        if (!current) return;
        startCheckout(current === 'sub' ? '' : current, current === 'sub', btn.dataset.gateway);
      });
    }
    update();
    if (picked) setTimeout(() => document.getElementById('plan-email')?.focus(), 250);
    return;
  }
  for (const btn of overlay.querySelectorAll('.plan-row')) {
    btn.addEventListener('click', () => startCheckout(btn.dataset.plan, btn.dataset.sub === '1'));
  }
  if (picked) {
    const go = () => startCheckout(picked === 'sub' ? '' : picked, picked === 'sub');
    document.getElementById('plan-continue').addEventListener('click', go);
    document.getElementById('plan-email').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); go(); } });
    setTimeout(() => document.getElementById('plan-email')?.focus(), 250);
  }
}

/** Send the chosen plan (or the monthly subscription) to Paystack. */
async function startCheckout(planId, isSubscription = false, gateway = '') {
  const input  = document.getElementById('plan-email');
  const status = document.getElementById('plan-picker-status');
  const email  = (input?.value || '').trim();

  // An inline field rather than prompt(): a native dialog on mobile is easy to
  // dismiss by accident, and loses what was typed when it happens.
  if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    if (status) status.textContent = 'Enter a valid email address first — your access code is sent there.';
    input?.focus();
    return;
  }

  if (status) status.textContent = 'Redirecting to payment…';
  const lockable = '#plan-picker .plan-row, #plan-continue, #plan-picker .pay-choice-btn';
  for (const b of document.querySelectorAll(lockable)) b.disabled = true;
  const unlock = () => {
    for (const b of document.querySelectorAll(lockable)) b.disabled = false;
    window._updatePlanPayChoice?.();
  };

  // Credit the QR poster / taster link that brought this buyer (routes/payments.js).
  let via = null;
  try { const t = JSON.parse(sessionStorage.getItem('mad_taster') || 'null'); if (t && t.campaign) via = { campaign: t.campaign }; } catch (e) {}
  try {
    // Subscription → /subscribe (Paystack plan); passes → /initialize. Both come back to
    // /mobile.html?payment=success&token=… via the callback (source=mobile).
    const response = await fetch(isSubscription ? '/api/payments/subscribe' : '/api/payments/initialize', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...(isSubscription ? { email, source: 'mobile' } : { email, plan: planId, source: 'mobile' }),
        ...(gateway ? { gateway } : {}),
        ...(via ? { via } : {}),
      })
    });
    const data = await response.json();
    if (response.ok && data.authorization_url) {
      window.location.href = data.authorization_url;
    } else {
      if (status) status.textContent = data.error || 'Could not start payment. Please try again.';
      unlock();
    }
  } catch (err) {
    console.error('[Mobile] Payment error:', err);
    if (status) status.textContent = 'Payment service unavailable. Please try again.';
    unlock();
  }
}
