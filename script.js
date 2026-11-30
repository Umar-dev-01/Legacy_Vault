/* Amanah · front-end
   ------------------------------------------------------------------
   GO LIVE: paste your Google Apps Script web app URL into API_URL.
   While API_URL is empty the site runs as a self-contained demo:
   accounts live in this browser, nothing is emailed, and every email
   appears in the demo inbox (top bar).
   ------------------------------------------------------------------ */
(function () {
  'use strict';

  const SUPABASE_URL = 'https://mmomkpujdxcqpjetgpye.supabase.co';
  const SUPABASE_KEY = 'sb_publishable_wvcXBvRQyyTIOn0WRw2CuA_yaQY5ojH';

  const supabaseClient = window.supabase.createClient(
    SUPABASE_URL,
    SUPABASE_KEY
  );

  const CONFIG = {
    API_URL: '',
    GOOGLE_CLIENT_ID: '',
    CHECK_IN_DAYS: 90,
    REMINDER_DAYS: [15, 1],
    MAX_RECIPIENTS: 10,
    MAX_MESSAGE: 15000,
    MAX_NOTE: 1500,
    MIN_PASSWORD: 8,
    RESEND_SECONDS: 60,
  };

  const DAY = 86400000;
  const DEMO = false;
  const DEMO_EMAIL = 'demo@amanah.example';
  const DEMO_PASSWORD = 'amanah-demo';

  /* ================= helpers ================= */
  const $ = (s, el) => (el || document).querySelector(s);
  const $$ = (s, el) => Array.from((el || document).querySelectorAll(s));
  // Attach a listener only if the element exists, so one missing element can't stop the whole page.
  function on(target, type, fn) {
    const el = typeof target === 'string' ? $(target) : target;
    if (el) el.addEventListener(type, fn);
    else if (window.console) console.warn('Amanah: element not found', target);
  }
  // Forms run through script: submit buttons, the Enter key and the native submit event
  // all call the same handler. This keeps buttons working even where a page is embedded
  // in a frame that blocks normal form submission.
  const formRunners = new Map();
  function bindForm(target, handler) {
    const form = typeof target === 'string' ? $(target) : target;
    if (!form) { if (window.console) console.warn('Amanah: form not found', target); return; }
    let running = false;
    const run = async () => {
      if (running) return;
      running = true;
      try { await handler(form); } finally { running = false; }
    };
    formRunners.set(form, run);
    form.addEventListener('submit', e => { e.preventDefault(); run(); });
  }
  function submitForm(target) {
    const form = typeof target === 'string' ? $(target) : target;
    const run = form && formRunners.get(form);
    if (run) run();
  }
  const TYPING_INPUTS = { text: 1, email: 1, password: 1, search: 1, tel: 1, url: 1, number: 1 };
  document.addEventListener('click', e => {
    const b = e.target.closest && e.target.closest('button[type="submit"], input[type="submit"]');
    if (!b || b.disabled) return;
    const run = b.form && formRunners.get(b.form);
    if (run) { e.preventDefault(); run(); }
  });
  document.addEventListener('keydown', e => {
    if (e.key !== 'Enter' || e.isComposing) return;
    const t = e.target;
    if (!t || t.tagName !== 'INPUT' || !TYPING_INPUTS[t.type]) return;
    const run = t.form && formRunners.get(t.form);
    if (run) { e.preventDefault(); run(); }
  });
  const esc = v => String(v == null ? '' : v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const EMAIL_RE = /^[A-Za-z0-9][A-Za-z0-9._%+'-]*@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}$/;
  const TZ = (() => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch (e) { return 'UTC'; } })();
  const reduceMotion = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);

  const fmtDate = ms => new Date(ms).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
  const fmtShort = ms => new Date(ms).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
  const fmtLong = ms => new Date(ms).toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
  const fmtDateTime = ms => new Date(ms).toLocaleString(undefined, { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' });
  const plural = (n, one, many) => n + ' ' + (n === 1 ? one : (many || one + 's'));
  const words = s => (String(s || '').trim().match(/\S+/g) || []).length;
  const initials = name => (String(name || '').trim().split(/\s+/).slice(0, 2).map(p => p.charAt(0)).join('') || '?').toUpperCase();

  function relTime(ms, t) {
    const d = t - ms;
    if (d < 60000) return 'just now';
    if (d < 3600000) return plural(Math.floor(d / 60000), 'minute') + ' ago';
    if (d < DAY) return plural(Math.floor(d / 3600000), 'hour') + ' ago';
    if (d < 2 * DAY) return 'yesterday';
    if (d < 14 * DAY) return plural(Math.floor(d / DAY), 'day') + ' ago';
    return 'on ' + fmtDate(ms);
  }
  function listNames(people) {
    const n = (people || []).map(p => p.name);
    if (!n.length) return 'the people you chose';
    if (n.length === 1) return n[0];
    if (n.length <= 3) return n.slice(0, -1).join(', ') + ' and ' + n[n.length - 1];
    return n.slice(0, 2).join(', ') + ' and ' + (n.length - 2) + ' others';
  }

  // localStorage with an in-memory fallback (private windows, blocked storage)
  const mem = {};
  const store = {
    get(k) {
      try { const v = localStorage.getItem(k); if (v != null) return JSON.parse(v); } catch (e) { /* fall through */ }
      return k in mem ? mem[k] : null;
    },
    set(k, v) { mem[k] = v; try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* memory only */ } },
    del(k) { delete mem[k]; try { localStorage.removeItem(k); } catch (e) { /* ignore */ } },
  };

  /* ================= email texts (demo inbox + preview) ================= */
  function mailFor(kind, c) {
    const days = CONFIG.CHECK_IN_DAYS;
    if (kind === 'code') {
      const reset = c.purpose === 'reset';
      return {
        to: c.to, code: c.code, purpose: c.purpose,
        subject: reset ? `${c.code} is your Amanah password reset code` : `${c.code} is your Amanah verification code`,
        body: `Hi ${c.name},\n\n${reset ? 'Use this code to choose a new password:' : 'Use this code to confirm your email address:'}\n\n${c.code}\n\nThe code works for 15 minutes. If you didn't ask for it, you can ignore this email.`,
      };
    }
    if (kind === 'reminder') {
      const last = c.left <= DAY;
      const d = Math.max(1, Math.ceil(c.left / DAY));
      return {
        to: c.to, key: c.key,
        subject: last ? 'Last reminder: your will is sent within 24 hours' : `${d} days left: are you still here?`,
        body: `Hi ${c.name},\n\nIf we don't hear from you, your will goes to ${listNames(c.recipients)} on ${fmtDateTime(c.deadline)}.\n\nIf you're still here, click the button below and you get another ${days} days. You don't need to sign in.\n\n[ I'm still here ]\n\nYou last checked in on ${fmtDate(c.lastCheckIn)}.`,
      };
    }
    if (kind === 'delivery') {
      const p = c.person;
      return {
        to: p.email,
        subject: `A message from ${c.ownerName}`,
        body: `Dear ${p.name},\n\n${c.ownerName} wrote the message below and asked Amanah to send it to you if they stopped responding. They last checked in on ${fmtDate(c.lastCheckIn)} and did not answer our reminders after that.\n\nWe're sorry if this reaches you at a difficult time.\n\n──────────\n${c.message}\n──────────` +
          (p.note ? `\n\nA note just for you:\n${p.note}` : '') +
          `\n\nThis message is not a legal will. If you believe ${c.ownerName} is safe, please contact them directly.`,
      };
    }
    if (kind === 'delivered') {
      return {
        to: c.to,
        subject: 'Your will has been delivered',
        body: `Hi ${c.name},\n\nWe didn't hear from you for ${days} days, so on ${fmtDateTime(c.at)} your will was sent to ${listNames(c.recipients)}.\n\nIf you're reading this, please contact them. They may be worried.`,
      };
    }
    if (kind === 'password') {
      return {
        to: c.to,
        subject: 'Your Amanah password was changed',
        body: `Hi ${c.name},\n\nThe password for your Amanah account was just changed, and other devices were signed out.\n\nIf this wasn't you, reset your password from the sign-in page straight away.`,
      };
    }
    return { to: c.to, subject: 'Amanah', body: '' };
  }

  const SAMPLE_MESSAGE = 'To my family,\n\nIf you are reading this, I could not say these things in person.\n\n1. I owe Usman Tariq 40,000. Please repay him first. The receipt is in the blue diary in my desk drawer.\n2. My bank papers and the house file are in the steel cupboard, top shelf. Sara has the key.\n3. Divide what I leave as the law and our faith require. Ask Maulana Sahib at the masjid if you are unsure.\n4. Give my books to the school library in our village.\n\nForgive me for any hurt I caused. Look after each other.\n\nAhmed';

  /* ================= demo backend (runs in this browser) ================= */
  function createDemo() {
    const KEY = 'amanah-demo-v2';
    let s = store.get(KEY);
    if (!s || s.v !== 2 || !s.users) s = seed();
    const now = () => Date.now() + s.offset * DAY;
    const save = () => store.set(KEY, s);
    const rid = () => Math.random().toString(36).slice(2, 10) + Math.random().toString(36).slice(2, 10);

    // Demo only. The real backend stores salted, peppered HMAC-SHA256 hashes (Code.gs).
    function hash(str) {
      let h = 2166136261 >>> 0;
      for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
      return h.toString(16);
    }
    function fail(msg, code) { const e = new Error(msg); e.userFacing = true; e.code = code || ''; throw e; }
    const txt = (v, max) => String(v == null ? '' : v).replace(/\r\n?/g, '\n').trim().slice(0, max);
    const low = v => String(v || '').trim().toLowerCase();

    function seed() {
      const t = Date.now();
      const start = t - 28 * DAY;
      const u = {
        id: 'u_demo', email: DEMO_EMAIL, name: 'Ahmed Raza', status: 'active', tz: TZ,
        createdAt: start - 2 * 3600000, salt: 'demo', pass: hash('demo' + DEMO_PASSWORD), code: null,
        log: [{ at: start - 2 * 3600000, text: 'Account created' }, { at: start, text: 'Will saved. Your 90-day timer started.' }],
      };
      const w = {
        id: 'w_demo', uid: u.id, status: 'active', ownerName: u.name, ownerEmail: u.email,
        message: SAMPLE_MESSAGE,
        recipients: [
          { name: 'Sara Raza', email: 'sara.raza@example.com', relation: 'Wife', note: 'The cupboard key is the small brass one on your ring. Thank you for nineteen years.', sentAt: 0 },
          { name: 'Hamza Raza', email: 'hamza.raza@example.com', relation: 'Son', note: 'Be gentle with your mother, and finish your degree.', sentAt: 0 },
          { name: 'Usman Tariq', email: 'usman.tariq@example.com', relation: 'Friend', note: 'Thank you for trusting me. My family will repay you before anything else is divided.', sentAt: 0 },
        ],
        createdAt: start, updatedAt: start, lastCheckIn: start, deadline: start + CONFIG.CHECK_IN_DAYS * DAY,
        remindersSent: [], links: [], deliveredAt: 0,
      };
      return { v: 2, offset: 0, users: { [u.id]: u }, sessions: {}, wills: { [w.id]: w }, outbox: [] };
    }

    function log(u, text, at) { u.log.push({ at: at || now(), text }); if (u.log.length > 30) u.log.splice(0, u.log.length - 30); }
    function send(kind, c, at) {
      s.outbox.unshift(Object.assign({ id: 'm_' + rid(), at: at || now(), read: false, kind }, mailFor(kind, c)));
      if (s.outbox.length > 60) s.outbox.length = 60;
    }
    const userByEmail = e => Object.values(s.users).find(u => u.email && u.email === e && u.status !== 'deleted');
    function session(b) {
      const ss = b.token && s.sessions[b.token];
      if (!ss || ss.exp < Date.now()) fail('Your session has ended. Please sign in again.', 'auth'); // real time, so skipping ahead doesn't sign you out
      const u = s.users[ss.uid];
      if (!u || u.status !== 'active') fail('Your session has ended. Please sign in again.', 'auth');
      return u;
    }
    function newSession(u) { const t = 's_' + rid() + rid(); s.sessions[t] = { uid: u.id, exp: Date.now() + 30 * DAY }; return t; }
    function killSessions(u, except) { Object.keys(s.sessions).forEach(k => { if (s.sessions[k].uid === u.id && k !== except) delete s.sessions[k]; }); }
    const willOf = u => Object.values(s.wills).filter(w => w.uid === u.id && (w.status === 'active' || w.status === 'delivered')).sort((a, b) => b.createdAt - a.createdAt)[0] || null;
    function pubWill(w) {
      return {
        status: w.status, message: w.message,
        recipients: w.recipients.map(p => ({ name: p.name, email: p.email, relation: p.relation || '', note: p.note || '', sentAt: p.sentAt || 0 })),
        createdAt: w.createdAt, updatedAt: w.updatedAt, lastCheckIn: w.lastCheckIn, deadline: w.deadline,
        deliveredAt: w.deliveredAt, remindersSent: w.remindersSent.slice(),
        checkInDays: CONFIG.CHECK_IN_DAYS, reminderDays: CONFIG.REMINDER_DAYS.slice(),
      };
    }
    function out(u, token) {
      const w = willOf(u);
      const r = {
        ok: true,
        user: { name: u.name, email: u.email, timeZone: u.tz, createdAt: u.createdAt, hasPassword: !!u.pass, google: !!u.google },
        will: w ? pubWill(w) : null,
        activity: u.log.slice(-8).reverse(),
        serverTime: now(),
      };
      if (token) r.token = token;
      return r;
    }
    function sendCode(u, purpose) {
      const c = String(Math.floor(100000 + Math.random() * 900000));
      u.code = { c, purpose, exp: now() + 15 * 60000, tries: 0 };
      send('code', { to: u.email, name: u.name, code: c, purpose });
    }
    function checkCode(u, purpose, code) {
      const k = u.code;
      if (!k || k.purpose !== purpose || now() > k.exp) fail('This code has expired. Send yourself a new one.');
      if (k.tries >= 5) fail('Too many wrong codes. Send yourself a new one.');
      if (String(code || '').trim() !== k.c) { k.tries++; fail("That code isn't right. Use the code from our latest email."); }
      u.code = null;
    }
    function checkPassword(pw) { if (String(pw || '').length < CONFIG.MIN_PASSWORD) fail(`Use at least ${CONFIG.MIN_PASSWORD} characters for your password.`); }
    function setPassword(u, pw) { u.salt = rid(); u.pass = hash(u.salt + pw); }
    function cleanWill(b, u) {
      const message = txt(b.message, CONFIG.MAX_MESSAGE);
      if (!message) fail('Write your will before saving.');
      const list = Array.isArray(b.recipients) ? b.recipients : [];
      if (!list.length) fail('Add at least one person to receive your will.');
      if (list.length > CONFIG.MAX_RECIPIENTS) fail(`You can add up to ${CONFIG.MAX_RECIPIENTS} people.`);
      const seen = {};
      const recipients = list.map((p, i) => {
        const name = txt(p.name, 80);
        const email = low(p.email);
        if (!name) fail(`Person ${i + 1} needs a name.`);
        if (!EMAIL_RE.test(email)) fail(`Add a valid email address for ${name}.`);
        if (email === u.email) fail(`${name} can't use your own email address.`);
        if (seen[email]) fail(`${email} is listed twice.`);
        seen[email] = true;
        return { name, email, relation: txt(p.relation, 60), note: txt(p.note, CONFIG.MAX_NOTE), sentAt: 0 };
      });
      return { message, recipients };
    }
    function checkIn(w) { const t = now(); w.lastCheckIn = t; w.deadline = t + CONFIG.CHECK_IN_DAYS * DAY; w.remindersSent = []; }

    const A = {
      signup(b) {
        const name = txt(b.name, 80), email = low(b.email), pw = String(b.password || '');
        if (!name) fail('Enter your name.');
        if (!EMAIL_RE.test(email)) fail('Enter a valid email address.');
        checkPassword(pw);
        let u = userByEmail(email);
        if (u && u.status === 'active') fail('An account with this email already exists. Sign in instead.');
        if (!u) { u = { id: 'u_' + rid(), email, status: 'unverified', createdAt: now(), log: [], code: null }; s.users[u.id] = u; }
        u.name = name; u.tz = b.timeZone || TZ;
        setPassword(u, pw);
        sendCode(u, 'verify');
        return { ok: true, needsVerify: true, email };
      },
      verify(b) {
        const u = userByEmail(low(b.email));
        if (!u) fail("We couldn't find that account. Check the email address.");
        checkCode(u, 'verify', b.code);
        if (u.status === 'unverified') { u.status = 'active'; log(u, 'Account created'); }
        return out(u, newSession(u));
      },
      resend(b) {
        const u = userByEmail(low(b.email));
        if (u && b.purpose === 'verify' && u.status === 'unverified') sendCode(u, 'verify');
        if (u && b.purpose === 'reset' && u.status === 'active') sendCode(u, 'reset');
        return { ok: true };
      },
      signin(b) {
        const u = userByEmail(low(b.email));
        if (u && !u.pass) fail('This account uses Google sign-in. Choose Continue with Google, or set a password with "Forgot password?".');
        if (!u || hash(u.salt + String(b.password || '')) !== u.pass) fail('Email or password is incorrect.');
        if (u.status === 'unverified') { sendCode(u, 'verify'); return { ok: true, needsVerify: true, email: u.email }; }
        return out(u, newSession(u));
      },
      forgot(b) {
        const u = userByEmail(low(b.email));
        if (u && u.status === 'active') sendCode(u, 'reset');
        return { ok: true };
      },
      // On the live site Google confirms the email address. Here the preview dialog supplies it.
      google(b) {
        const d = b.demo || {};
        const email = low(d.email);
        if (!EMAIL_RE.test(email)) fail('Enter a valid email address.');
        let u = userByEmail(email);
        if (u && u.status === 'unverified') {
          u.status = 'active'; u.pass = ''; u.salt = ''; u.code = null;
          log(u, 'Account created with Google');
        } else if (!u) {
          u = { id: 'u_' + rid(), email, name: txt(d.name, 80) || email.split('@')[0], status: 'active', tz: b.timeZone || TZ, createdAt: now(), salt: '', pass: '', log: [], code: null };
          s.users[u.id] = u;
          log(u, 'Account created with Google');
        }
        u.google = true;
        return out(u, newSession(u));
      },
      reset(b) {
        const u = userByEmail(low(b.email));
        if (!u || u.status !== 'active') fail("That code isn't right. Use the code from our latest email.");
        checkCode(u, 'reset', b.code);
        checkPassword(b.password);
        setPassword(u, String(b.password));
        killSessions(u);
        log(u, 'Password reset');
        send('password', { to: u.email, name: u.name });
        return out(u, newSession(u));
      },
      me(b) { return out(session(b)); },
      saveWill(b) {
        const u = session(b);
        const data = cleanWill(b, u);
        let w = willOf(u);
        if (w && w.status === 'active') {
          w.message = data.message; w.recipients = data.recipients; w.updatedAt = now();
          checkIn(w);
          log(u, 'Will updated. Timer reset to 90 days.');
        } else {
          if (!b.agreed) fail('Tick the box to confirm you understand how delivery works.');
          if (w) w.status = 'archived';
          w = {
            id: 'w_' + rid(), uid: u.id, status: 'active', ownerName: u.name, ownerEmail: u.email,
            message: data.message, recipients: data.recipients,
            createdAt: now(), updatedAt: now(), remindersSent: [], links: [], deliveredAt: 0,
          };
          checkIn(w);
          s.wills[w.id] = w;
          log(u, 'Will saved. Your 90-day timer started.');
        }
        return out(u);
      },
      checkin(b) {
        const u = session(b);
        const w = willOf(u);
        if (!w || w.status !== 'active') fail('There is no active will to check in for.');
        checkIn(w);
        log(u, 'Checked in. Timer reset to 90 days.');
        return out(u);
      },
      checkinLink(b) {
        const parts = String(b.key || '').split('.');
        const w = s.wills[parts[0]];
        if (!w || !parts[1] || w.links.indexOf(parts[1]) === -1) fail('This link has expired. Sign in to check in from your dashboard.');
        if (w.status !== 'active') fail('This will is no longer active.');
        checkIn(w);
        const u = s.users[w.uid];
        if (u) log(u, 'Checked in from a reminder email.');
        return { ok: true, name: w.ownerName, deadline: w.deadline };
      },
      deleteWill(b) {
        const u = session(b);
        const w = willOf(u);
        if (w) { w.status = 'deleted'; w.message = ''; w.recipients = []; w.links = []; log(u, 'Will deleted.'); }
        return out(u);
      },
      updateProfile(b) {
        const u = session(b);
        const name = txt(b.name, 80);
        if (!name) fail('Enter your name.');
        u.name = name;
        if (b.timeZone) u.tz = b.timeZone;
        const w = willOf(u);
        if (w && w.status === 'active') w.ownerName = name;
        return out(u);
      },
      changePassword(b) {
        const u = session(b);
        const had = !!u.pass;
        if (had && hash(u.salt + String(b.current || '')) !== u.pass) fail('Your current password is incorrect.');
        checkPassword(b.password);
        setPassword(u, String(b.password));
        killSessions(u, b.token);
        log(u, had ? 'Password changed' : 'Password added');
        send('password', { to: u.email, name: u.name });
        return out(u);
      },
      signout(b) { if (b.token) delete s.sessions[b.token]; return { ok: true }; },
      signoutAll(b) { killSessions(session(b)); return { ok: true }; },
      deleteAccount(b) {
        const u = session(b);
        if (u.pass && hash(u.salt + String(b.password || '')) !== u.pass) fail('Your password is incorrect.');
        if (!u.pass && low(b.confirmEmail) !== u.email) fail('Type your email address exactly to confirm.');
        Object.values(s.wills).forEach(w => { if (w.uid === u.id) { w.status = 'deleted'; w.message = ''; w.recipients = []; w.links = []; } });
        killSessions(u);
        u.status = 'deleted'; u.email = ''; u.name = ''; u.log = [];
        return { ok: true };
      },
    };

    // Same rules as hourlyCheck() in Code.gs
    function process(t) {
      let count = 0;
      Object.values(s.users).forEach(u => {
        if (u.status === 'unverified' && t - u.createdAt > 7 * DAY) { u.status = 'deleted'; u.email = ''; }
      });
      Object.values(s.wills).forEach(w => {
        if (w.status !== 'active') return;
        const u = s.users[w.uid];
        const left = w.deadline - t;
        if (left <= 0) {
          w.recipients.forEach(p => {
            if (p.sentAt) return;
            send('delivery', { person: p, ownerName: w.ownerName, message: w.message, lastCheckIn: w.lastCheckIn }, t);
            p.sentAt = t; count++;
          });
          w.status = 'delivered'; w.deliveredAt = t; w.links = [];
          send('delivered', { to: w.ownerEmail, name: w.ownerName, recipients: w.recipients, at: t }, t); count++;
          if (u) log(u, `Will delivered to ${plural(w.recipients.length, 'person', 'people')}.`, t);
          return;
        }
        const due = CONFIG.REMINDER_DAYS.filter(d => left <= d * DAY && w.remindersSent.indexOf(d) === -1);
        if (!due.length) return;
        const k = rid();
        w.links.push(k);
        if (w.links.length > 3) w.links.shift();
        send('reminder', { to: w.ownerEmail, name: w.ownerName, recipients: w.recipients, deadline: w.deadline, lastCheckIn: w.lastCheckIn, left, key: w.id + '.' + k }, t);
        w.remindersSent = w.remindersSent.concat(due);
        count++;
        if (u) log(u, `Reminder sent: ${plural(Math.max(1, Math.ceil(left / DAY)), 'day')} left.`, t);
      });
      return count;
    }

    return {
      now,
      async call(action, body) {
        await sleep(action === 'me' ? 0 : 320);
        try {
          const fn = A[action];
          if (!fn) fail('Unknown request.');
          const r = fn(body || {});
          save();
          return JSON.parse(JSON.stringify(r));
        } catch (e) {
          if (!e.userFacing) throw e;
          save();
          return { ok: false, error: e.message, code: e.code };
        }
      },
      skip(days) { let n = 0; for (let i = 0; i < days; i++) { s.offset += 1; n += process(now()); } save(); return n; },
      reset() { s = seed(); save(); },
      get offset() { return s.offset; },
      get outbox() { return s.outbox; },
      unread() { return s.outbox.filter(m => !m.read).length; },
      markRead() { s.outbox.forEach(m => { m.read = true; }); save(); },
    };
  }

  /* ================= API (real server or demo) ================= */
  const Demo = DEMO ? createDemo() : null;
  const TOKEN_KEY = DEMO ? 'amanah-demo-token' : 'amanah-token';
  let token = store.get(TOKEN_KEY);
  let clockSkew = 0;
  const now = () => (DEMO ? Demo.now() : Date.now() + clockSkew);
  const state = { user: null, will: null, activity: [] };

  function setToken(t) { token = t || null; if (t) store.set(TOKEN_KEY, t); else store.del(TOKEN_KEY); }
  function applyState(d) { state.user = d.user; state.will = d.will || null; state.activity = d.activity || []; renderUserChrome(); }
  function clearState() { state.user = null; state.will = null; state.activity = []; renderUserChrome(); }

   async function loadSupabaseState(user) {
    if (!user) {
      setToken(null);
      clearState();
      return { ok: true };
    }

    const { data: sessionData } = await supabaseClient.auth.getSession();
    setToken(sessionData.session?.access_token || null);

    const { data: rows, error } = await supabaseClient
      .from('wills')
      .select('*, recipients(*)')
      .eq('user_id', user.id)
      .in('status', ['active', 'delivered'])
      .order('created_at', { ascending: false })
      .limit(1);

    if (error) throw error;

    const row = rows?.[0] || null;

    const will = row ? {
      id: row.id,
      status: row.status,
      message: row.message || '',
      recipients: (row.recipients || [])
        .sort((a, b) => (a.position || 0) - (b.position || 0))
        .map(p => ({
          name: p.name,
          email: p.email,
          relation: p.relation || '',
          note: p.note || '',
          sentAt: p.sent_at ? new Date(p.sent_at).getTime() : 0
        })),
      createdAt: new Date(row.created_at).getTime(),
      updatedAt: new Date(row.confirmed_at || row.created_at).getTime(),
      lastCheckIn: row.last_checkin ? new Date(row.last_checkin).getTime() : 0,
      deadline: row.deadline ? new Date(row.deadline).getTime() : 0,
      deliveredAt: row.delivered_at ? new Date(row.delivered_at).getTime() : 0,
      remindersSent: row.reminders_sent || [],
      checkInDays: CONFIG.CHECK_IN_DAYS,
      reminderDays: CONFIG.REMINDER_DAYS
    } : null;

    const result = {
      ok: true,
      user: {
        name: user.user_metadata?.full_name || user.user_metadata?.name || user.email.split('@')[0],
        email: user.email,
        timeZone: user.user_metadata?.time_zone || TZ,
        createdAt: new Date(user.created_at).getTime(),
        hasPassword: !!user.app_metadata?.providers?.includes('email'),
        google: user.app_metadata?.providers?.includes('google') || false
      },
      will,
      activity: []
    };

    applyState(result);
    return result;
  }

  async function api(action, payload, opts) {
    const b = payload || {};
    let result;

    try {
      switch (action) {
        case 'signup': {
          const { data, error } = await supabaseClient.auth.signUp({
            email: b.email.trim().toLowerCase(),
            password: b.password,
            options: {
              data: {
                full_name: b.name,
                time_zone: b.timeZone || TZ
              },
              emailRedirectTo: 'https://umar-dev-01.github.io/Legacy_Vault/'
            }
          });

          if (error) throw error;

          return {
            ok: true,
            needsVerify: true,
            email: b.email
          };
        }

        case 'verify':
          throw new Error('Please open the confirmation link sent to your email. Then return here and sign in.');

        case 'signin': {
          const { data, error } = await supabaseClient.auth.signInWithPassword({
            email: b.email.trim().toLowerCase(),
            password: b.password
          });

          if (error) throw error;

          return await loadSupabaseState(data.user);
        }

        case 'google': {
          const { error } = await supabaseClient.auth.signInWithOAuth({
            provider: 'google',
            options: {
              redirectTo: 'https://umar-dev-01.github.io/Legacy_Vault/'
            }
          });

          if (error) throw error;
          return { ok: true };
        }

        case 'me': {
          const { data, error } = await supabaseClient.auth.getUser();
          if (error) throw error;
          return await loadSupabaseState(data.user);
        }

        case 'forgot': {
          const { error } = await supabaseClient.auth.resetPasswordForEmail(
            b.email.trim().toLowerCase(),
            {
              redirectTo: 'https://umar-dev-01.github.io/Legacy_Vault/'
            }
          );

          if (error) throw error;
          return { ok: true };
        }

        case 'reset': {
          const { error } = await supabaseClient.auth.updateUser({
            password: b.password
          });

          if (error) throw error;

          const { data } = await supabaseClient.auth.getUser();
          return await loadSupabaseState(data.user);
        }

        case 'resend': {
          const { error } = await supabaseClient.auth.resend({
            type: 'signup',
            email: b.email.trim().toLowerCase()
          });

          if (error) throw error;
          return { ok: true };
        }

        case 'saveWill': {
          const { data: authData, error: authError } =
            await supabaseClient.auth.getUser();

          if (authError || !authData.user) {
            throw new Error('Please sign in again.');
          }

          const user = authData.user;
          const { data: existing, error: findError } = await supabaseClient
            .from('wills')
            .select('id')
            .eq('user_id', user.id)
            .eq('status', 'active')
            .maybeSingle();

          if (findError) throw findError;

          const timestamp = new Date().toISOString();
          const willData = {
            user_id: user.id,
            owner_name: user.user_metadata?.full_name || user.email.split('@')[0],
            owner_email: user.email,
            message: b.message,
            time_zone: TZ,
            status: 'active',
            confirmed_at: timestamp,
            last_checkin: timestamp,
            deadline: new Date(Date.now() + CONFIG.CHECK_IN_DAYS * DAY).toISOString(),
            reminders_sent: [],
            delivered_at: null
          };

          let savedWill;

          if (existing) {
            const { data, error } = await supabaseClient
              .from('wills')
              .update(willData)
              .eq('id', existing.id)
              .select()
              .single();

            if (error) throw error;
            savedWill = data;
          } else {
            if (!b.agreed) {
              throw new Error('Please confirm that you understand how delivery works.');
            }

            const { data, error } = await supabaseClient
              .from('wills')
              .insert(willData)
              .select()
              .single();

            if (error) throw error;
            savedWill = data;
          }

          await supabaseClient
            .from('recipients')
            .delete()
            .eq('will_id', savedWill.id);

          const recipientRows = (b.recipients || []).map((p, i) => ({
            will_id: savedWill.id,
            name: p.name,
            email: p.email,
            relation: p.relation || '',
            note: p.note || '',
            position: i
          }));

          const { error: recipientError } = await supabaseClient
            .from('recipients')
            .insert(recipientRows);

          if (recipientError) throw recipientError;

          return await loadSupabaseState(user);
        }

        case 'checkin': {
          const { data: authData, error: authError } =
            await supabaseClient.auth.getUser();

          if (authError || !authData.user) throw new Error('Please sign in again.');

          const timestamp = new Date().toISOString();

          const { data: willRow, error: findError } = await supabaseClient
            .from('wills')
            .select('id')
            .eq('user_id', authData.user.id)
            .eq('status', 'active')
            .maybeSingle();

          if (findError) throw findError;
          if (!willRow) throw new Error('There is no active will to check in for.');

          const { error } = await supabaseClient
            .from('wills')
            .update({
              last_checkin: timestamp,
              deadline: new Date(Date.now() + CONFIG.CHECK_IN_DAYS * DAY).toISOString(),
              reminders_sent: [],
              confirmed_at: timestamp
            })
            .eq('id', willRow.id);

          if (error) throw error;
          return await loadSupabaseState(authData.user);
        }

        case 'deleteWill': {
          const { data: authData, error: authError } =
            await supabaseClient.auth.getUser();

          if (authError || !authData.user) throw new Error('Please sign in again.');

          const { error } = await supabaseClient
            .from('wills')
            .update({
              status: 'deleted',
              message: '',
              deadline: null
            })
            .eq('user_id', authData.user.id)
            .eq('status', 'active');

          if (error) throw error;
          return await loadSupabaseState(authData.user);
        }

        case 'updateProfile': {
          const { error } = await supabaseClient.auth.updateUser({
            data: {
              full_name: b.name,
              time_zone: b.timeZone || TZ
            }
          });

          if (error) throw error;

          const { data: authData } = await supabaseClient.auth.getUser();

          await supabaseClient
            .from('wills')
            .update({
              owner_name: b.name,
              time_zone: b.timeZone || TZ
            })
            .eq('user_id', authData.user.id)
            .eq('status', 'active');

          return await loadSupabaseState(authData.user);
        }

        case 'changePassword': {
          const { data: authData, error: authError } =
            await supabaseClient.auth.getUser();

          if (authError || !authData.user) throw new Error('Please sign in again.');

          if (b.current) {
            const { error: checkError } =
              await supabaseClient.auth.signInWithPassword({
                email: authData.user.email,
                password: b.current
              });

            if (checkError) throw new Error('Your current password is incorrect.');
          }

          const { error } = await supabaseClient.auth.updateUser({
            password: b.password
          });

          if (error) throw error;
          return await loadSupabaseState(authData.user);
        }

        case 'signout': {
          const { error } = await supabaseClient.auth.signOut();
          if (error) throw error;
          setToken(null);
          clearState();
          return { ok: true };
        }

        case 'signoutAll': {
          const { error } = await supabaseClient.auth.signOut({ scope: 'global' });
          if (error) throw error;
          setToken(null);
          clearState();
          return { ok: true };
        }

        case 'checkinLink':
          throw new Error('Email check-in links need a secure server function before they can be enabled.');

        case 'deleteAccount':
          throw new Error('Account deletion needs a secure server function before it can be enabled.');

        default:
          throw new Error('This feature is not connected yet: ' + action);
      }
    } catch (error) {
      const message = error?.message || 'Something went wrong. Please try again.';
      const e = new Error(message);
      if (message.toLowerCase().includes('session') ||
          message.toLowerCase().includes('jwt')) {
        e.code = 'auth';
      }
      throw e;
    }
  }

  function handleAuthLost(msg) {
    setToken(null);
    clearState();
    if (APP_VIEWS[currentView]) pending.after = currentName;
    toast(msg || 'Please sign in again.', true);
    go('signin');
  }

  /* ================= UI helpers ================= */
  const toastEl = $('#toast');
  let toastTimer = 0;
  function toast(msg, bad) {
    toastEl.textContent = msg;
    toastEl.classList.toggle('bad', !!bad);
    toastEl.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toastEl.hidden = true; }, bad ? 6000 : 4200);
  }
  function setBusy(btns, on) {
    (Array.isArray(btns) ? btns : [btns]).forEach(b => {
      if (!b) return;
      if (on) { b.dataset.label = b.innerHTML; b.textContent = 'Working…'; b.disabled = true; b.setAttribute('aria-busy', 'true'); }
      else { if (b.dataset.label) b.innerHTML = b.dataset.label; b.disabled = false; b.removeAttribute('aria-busy'); }
    });
  }
  function formError(form, msg, field) {
    const p = $('.form-error', form);
    if (p) { p.textContent = msg; p.hidden = false; }
    if (field) { field.setAttribute('aria-invalid', 'true'); field.focus(); }
  }
  function clearFormError(form) {
    const p = $('.form-error', form);
    if (p) p.hidden = true;
    $$('[aria-invalid]', form).forEach(el => el.removeAttribute('aria-invalid'));
  }
  function openDialog(id) {
    const d = document.getElementById(id);
    if (!d) return;
    if (typeof d.showModal === 'function') { if (!d.open) d.showModal(); } else d.setAttribute('open', '');
  }
  function closeDialog(d) { if (d.close) d.close(); else d.removeAttribute('open'); }

  /* ================= the 90-tick dial ================= */
  const SVGNS = 'http://www.w3.org/2000/svg';
  function svgEl(tag, attrs, text) {
    const el = document.createElementNS(SVGNS, tag);
    Object.keys(attrs).forEach(k => el.setAttribute(k, attrs[k]));
    if (text != null) el.textContent = text;
    return el;
  }
  function drawDial(svg, o) {
    if (!svg) return;
    const total = o.total || CONFIG.CHECK_IN_DAYS;
    const reminders = o.reminders || CONFIG.REMINDER_DAYS;
    const active = o.status === 'active';
    const left = active ? Math.max(0, Math.min(total, o.left)) : 0;
    const elapsed = total - left;
    const C = 120;
    const ang = i => (i / total) * Math.PI * 2 - Math.PI / 2;
    const pt = (r, a) => [(C + r * Math.cos(a)).toFixed(2), (C + r * Math.sin(a)).toFixed(2)];
    svg.textContent = '';
    svg.setAttribute('viewBox', '0 0 240 240');
    const lit = [];
    for (let i = 0; i < total; i++) {
      const rem = reminders.indexOf(total - i) !== -1;
      const a = pt(rem ? 84 : 93, ang(i));
      const b = pt(rem ? 110 : 105, ang(i));
      const line = svgEl('line', { x1: a[0], y1: a[1], x2: b[0], y2: b[1], class: 'tick' + (rem ? ' rem' : '') });
      if (active && i >= elapsed) { line.style.setProperty('--i', String(i - elapsed)); lit.push(line); }
      svg.appendChild(line);
    }
    svg.appendChild(svgEl('circle', { cx: C, cy: 5.5, r: 4.5, class: 'seal' }));
    if (active) { const n = pt(76, ang(elapsed)); svg.appendChild(svgEl('circle', { cx: n[0], cy: n[1], r: 3.5, class: 'now' })); }
    let label, num, unit, word = false;
    if (active) { label = `Day ${elapsed} of ${total}`; num = String(left); unit = left === 1 ? 'day left' : 'days left'; }
    else if (o.status === 'delivered') { label = 'Delivered'; num = 'Sent'; word = true; unit = o.deliveredAt ? fmtDate(o.deliveredAt) : ''; }
    else { label = 'Timer'; num = 'Off'; word = true; unit = 'no will saved'; }
    svg.appendChild(svgEl('text', { x: C, y: 94, class: 'dial-label' }, label));
    svg.appendChild(svgEl('text', { x: C, y: word ? 138 : 142, class: 'dial-num' + (word ? ' word' : '') }, num));
    svg.appendChild(svgEl('text', { x: C, y: 164, class: 'dial-unit' }, unit));
    const light = () => lit.forEach(l => l.classList.add('on'));
    if (o.animate && !reduceMotion) { svg.classList.add('animate'); requestAnimationFrame(() => requestAnimationFrame(light)); }
    else light();
  }

  /* ================= router ================= */
  const VIEW = { home: 'home', how: 'home', features: 'home', security: 'home', faq: 'home', signin: 'auth', signup: 'auth', forgot: 'auth', dashboard: 'dashboard', 'my-will': 'my-will', account: 'account', 'checked-in': 'checkin' };
  const APP_VIEWS = { dashboard: 1, 'my-will': 1, account: 1 };
  const pending = { email: '', after: 'dashboard' };
  let authStep = null; // 'verify' or 'reset': steps shown under the current auth address
  let currentView = '';
  let currentName = '';

  function go(name) {
    if (location.hash === '#' + name) route();
    else location.hash = name;
  }

  async function route() {
    let name = '';
    try { name = decodeURIComponent(location.hash.slice(1)); } catch (e) { name = ''; }
    if (name === 'main') return; // skip link
    if (!VIEW[name]) name = 'home';
    const view = VIEW[name];
    if (APP_VIEWS[view]) {
      if (!token) { pending.after = name; go('signin'); return; }
      if (!state.user) {
        showView(view, name);
        try { await api('me'); } catch (e) { if (e.code !== 'auth') toast(e.message, true); return; }
      }
    } else if (view === 'auth' && token && state.user) {
      go(pending.after && APP_VIEWS[VIEW[pending.after]] ? pending.after : 'dashboard');
      return;
    }
    if (view === 'auth') authStep = null;
    showView(view, name);
  }

  function showView(view, name) {
    const changed = view !== currentView;
    currentView = view;
    currentName = name;
    const app = !!APP_VIEWS[view];
    document.body.classList.toggle('is-app', app);
    document.body.classList.toggle('is-public', !app);
    $$('[data-view]').forEach(v => { v.hidden = v.dataset.view !== view; });
    $$('[data-nav]').forEach(a => { if (a.dataset.nav === name) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current'); });
    closeMenus();

    if (view === 'home') {
      const target = name !== 'home' ? document.getElementById(name) : null;
      if (target) requestAnimationFrame(() => target.scrollIntoView({ behavior: changed || reduceMotion ? 'auto' : 'smooth', block: 'start' }));
      else if (changed) window.scrollTo(0, 0);
    } else {
      window.scrollTo(0, 0);
    }

    if (view === 'auth') setAuthPanel(authStep || name);
    if (view === 'dashboard') renderDashboard();
    if (view === 'my-will') openEditor();
    if (view === 'account') renderAccount();
    if (view === 'checkin' && !$('#checkinRoot').firstElementChild) renderCheckinEmpty();

    if (view !== 'home') {
      const h = view === 'auth' ? $(`[data-panel="${authStep || name}"] h1`) : $(`[data-view="${view}"] h1`);
      if (h) setTimeout(() => { try { h.focus({ preventScroll: true }); } catch (e) { /* ignore */ } }, 0);
    }
  }

  /* ================= top bar & menus ================= */
  const menuBtn = $('#menuBtn');
  const mobileMenu = $('#mobileMenu');
  const userBtn = $('#userBtn');
  const userMenu = $('#userMenu');
  function closeMenus() {
    if (mobileMenu) mobileMenu.hidden = true;
    if (menuBtn) menuBtn.setAttribute('aria-expanded', 'false');
    if (userMenu) userMenu.hidden = true;
    if (userBtn) userBtn.setAttribute('aria-expanded', 'false');
  }
  on(menuBtn, 'click', () => {
    const open = mobileMenu.hidden;
    mobileMenu.hidden = !open;
    menuBtn.setAttribute('aria-expanded', String(open));
  });
  on(userBtn, 'click', e => {
    e.stopPropagation();
    const open = userMenu.hidden;
    userMenu.hidden = !open;
    userBtn.setAttribute('aria-expanded', String(open));
  });
  on(mobileMenu, 'click', e => { if (e.target.closest('a')) closeMenus(); });
  on(userMenu, 'click', e => { if (e.target.closest('a,button')) closeMenus(); });
  document.addEventListener('click', e => { if (userMenu && !userMenu.hidden && !e.target.closest('.user-menu')) closeMenus(); });
  document.addEventListener('keydown', e => { if (e.key === 'Escape') { closeMenus(); closeInbox(); } });

  function setText(sel, text) { const el = $(sel); if (el) el.textContent = text; }
  function renderUserChrome() {
    const u = state.user;
    document.body.classList.toggle('has-session', !!(token && u));
    const logo = $('#logoLink');
    if (logo) logo.setAttribute('href', token && u ? '#dashboard' : '#home');
    if (!u) return;
    setText('#userAvatar', initials(u.name));
    setText('#userName', (u.name || '').split(/\s+/)[0] || 'Account');
    setText('#menuName', u.name);
    setText('#menuEmail', u.email);
  }

  /* ================= auth ================= */
  function setAuthPanel(p) {
    $$('.auth-panel').forEach(x => { x.hidden = x.dataset.panel !== p; });
    if (p === 'verify') $('#verifyEmail').textContent = pending.email;
    if (p === 'reset') $('#resetEmail').textContent = pending.email;
    if (p === 'signin' && pending.email && !$('#siEmail').value) $('#siEmail').value = pending.email;
    if (p === 'forgot' && !$('#fgEmail').value) $('#fgEmail').value = pending.email || $('#siEmail').value;
    requestAnimationFrame(renderGoogleButtons);
  }
   bindForm('#resetForm', async f => {
    clearFormError(f);

    const password = $('#rsPassword').value;

    if (password.length < CONFIG.MIN_PASSWORD) {
      return formError(
        f,
        `Use at least ${CONFIG.MIN_PASSWORD} characters for your password.`,
        $('#rsPassword')
      );
    }

    const btn = $('button[type="submit"]', f);
    setBusy(btn, true);

    try {
      await api('reset', { password }, { noAuth: true });

      $('#rsPassword').value = '';
      toast('Your new password is saved.');

      authStep = null;
      afterAuth();

    } catch (err) {
      formError(f, err.message);
    } finally {
      setBusy(btn, false);
    }
  });
  const afterAuth = () => go(pending.after && APP_VIEWS[VIEW[pending.after]] ? pending.after : 'dashboard');

  bindForm('#signupForm', async f => {
    clearFormError(f);
    const name = $('#suName').value.trim();
    const email = $('#suEmail').value.trim().toLowerCase();
    const password = $('#suPassword').value;
    if (!name) return formError(f, 'Enter your full name.', $('#suName'));
    if (!EMAIL_RE.test(email)) return formError(f, 'Enter a valid email address. Reminders go there.', $('#suEmail'));
    if (password.length < CONFIG.MIN_PASSWORD) return formError(f, `Use at least ${CONFIG.MIN_PASSWORD} characters for your password.`, $('#suPassword'));
    if (!$('#suAgree').checked) return formError(f, 'Please agree to the Terms and Privacy policy.', $('#suAgree'));
    const btn = $('button[type="submit"]', f);
    setBusy(btn, true);
    try {
      await api('signup', { name, email, password, timeZone: TZ }, { noAuth: true });
      pending.email = email;
      $('#suPassword').value = '';
      showStep('verify');
    } catch (err) { formError(f, err.message); }
    finally { setBusy(btn, false); }
  });

  bindForm('#verifyForm', async f => {
    clearFormError(f);
    const code = $('#verifyCode').value.replace(/\D/g, '');
    if (code.length !== 6) return formError(f, 'Enter the 6-digit code from the email.', $('#verifyCode'));
    const btn = $('button[type="submit"]', f);
    setBusy(btn, true);
    try {
      await api('verify', { email: pending.email, code }, { noAuth: true });
      toast('Email confirmed. Welcome to Amanah.');
      authStep = null;
      afterAuth();
    } catch (err) { formError(f, err.message, $('#verifyCode')); }
    finally { setBusy(btn, false); }
  });

  bindForm('#signinForm', async f => {
    clearFormError(f);
    const email = $('#siEmail').value.trim().toLowerCase();
    const password = $('#siPassword').value;
    if (!EMAIL_RE.test(email)) return formError(f, 'Enter the email address you signed up with.', $('#siEmail'));
    if (!password) return formError(f, 'Enter your password.', $('#siPassword'));
    const btn = $('button[type="submit"]', f);
    setBusy(btn, true);
    try {
      const r = await api('signin', { email, password }, { noAuth: true });
      $('#siPassword').value = '';
      if (r.needsVerify) { pending.email = r.email || email; showStep('verify'); return; }
      toast(`Welcome back, ${(state.user.name || '').split(/\s+/)[0]}.`);
      afterAuth();
    } catch (err) { formError(f, err.message, $('#siPassword')); }
    finally { setBusy(btn, false); }
  });

  bindForm('#forgotForm', async f => {
    clearFormError(f);
    const email = $('#fgEmail').value.trim().toLowerCase();
    if (!EMAIL_RE.test(email)) return formError(f, 'Enter the email address you signed up with.', $('#fgEmail'));
    const btn = $('button[type="submit"]', f);
    setBusy(btn, true);
    try {
      await api('forgot', { email }, { noAuth: true });
      pending.email = email;
      showStep('reset');
    } catch (err) { formError(f, err.message); }
    finally { setBusy(btn, false); }
  });

  bindForm('#resetForm', async f => {
    clearFormError(f);
    const code = $('#resetCode').value.replace(/\D/g, '');
    const password = $('#rsPassword').value;
    if (code.length !== 6) return formError(f, 'Enter the 6-digit code from the email.', $('#resetCode'));
    if (password.length < CONFIG.MIN_PASSWORD) return formError(f, `Use at least ${CONFIG.MIN_PASSWORD} characters for your password.`, $('#rsPassword'));
    const btn = $('button[type="submit"]', f);
    setBusy(btn, true);
    try {
      await api('reset', { email: pending.email, code, password }, { noAuth: true });
      $('#rsPassword').value = '';
      toast('Your new password is saved.');
      authStep = null;
      afterAuth();
    } catch (err) { formError(f, err.message); }
    finally { setBusy(btn, false); }
  });

  let cooldownTimer = 0;
  let cooldownEnd = 0;
  function tickCooldown() {
    const left = Math.ceil((cooldownEnd - Date.now()) / 1000);
    $$('[data-act="resend"]').forEach(b => {
      b.disabled = left > 0;
      b.textContent = left > 0 ? `Send a new code (${left}s)` : 'Send a new code';
    });
    if (left <= 0) clearInterval(cooldownTimer);
  }
  function startCooldown() {
    cooldownEnd = Date.now() + CONFIG.RESEND_SECONDS * 1000;
    clearInterval(cooldownTimer);
    tickCooldown();
    cooldownTimer = setInterval(tickCooldown, 1000);
  }
  async function resend(purpose) {
    try {
      await api('resend', { email: pending.email, purpose }, { noAuth: true });
      startCooldown();
      toast(DEMO ? 'New code sent. Check the demo inbox.' : 'We sent a new code. Check your spam folder too.');
      if (DEMO) pulseInbox();
    } catch (err) { toast(err.message, true); }
  }

  function demoLogin() {
    $('#siEmail').value = DEMO_EMAIL;
    $('#siPassword').value = DEMO_PASSWORD;
    submitForm('#signinForm');
  }

  /* ---------- Continue with Google ---------- */
  // Live site: Google's own button (Google Identity Services). Google returns a signed
  // ID token, and the backend checks it with Google before signing the user in.
  // Preview: a clearly labelled dialog stands in, because Google's script can't load here.
  const GOOGLE_ON = DEMO || !!CONFIG.GOOGLE_CLIENT_ID;
  let googleReady = false;

 function setupGoogle() {
  $$('[data-oauth]').forEach(el => {
    el.hidden = false;

    el.addEventListener('click', async e => {
      e.preventDefault();

      try {
        await api('google', {}, { noAuth: true });
      } catch (err) {
        toast(err.message, true);
      }
    });
  });
}
  function hideGoogle() { $$('[data-oauth]').forEach(el => { el.hidden = true; }); }
  function renderGoogleButtons() {
    if (!googleReady) return;
    const dark = !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
    $$('[data-google-slot]').forEach(slot => {
      if (slot.dataset.rendered || !slot.offsetParent) return; // render once, when visible
      const width = Math.min(400, Math.max(220, Math.round(slot.getBoundingClientRect().width)));
      window.google.accounts.id.renderButton(slot, {
        type: 'standard', theme: dark ? 'filled_black' : 'outline', size: 'large',
        text: 'continue_with', shape: 'rectangular', logo_alignment: 'center', width,
      });
      slot.dataset.rendered = '1';
    });
  }
  async function googleSignedIn() {
    const first = (state.user.name || '').split(/\s+/)[0];
    toast(first ? `Welcome, ${first}.` : 'Welcome to Amanah.');
    authStep = null;
    afterAuth();
  }
  async function onGoogleCredential(resp) {
    if (!resp || !resp.credential) return;
    toast('Signing you in with Google…');
    try {
      await api('google', { credential: resp.credential, timeZone: TZ }, { noAuth: true });
      googleSignedIn();
    } catch (err) { toast(err.message, true); }
  }
  function openGoogleDemo() {
    const f = $('#googleDemoForm');
    f.reset();
    clearFormError(f);
    openDialog('googleDemoDialog');
    $('#gdName').focus();
  }
  bindForm('#googleDemoForm', async f => {
    clearFormError(f);
    const name = $('#gdName').value.trim();
    const email = $('#gdEmail').value.trim().toLowerCase();
    if (!name) return formError(f, 'Enter the name on the Google account.', $('#gdName'));
    if (!EMAIL_RE.test(email)) return formError(f, 'Enter a valid email address.', $('#gdEmail'));
    const btn = $('button[type="submit"]', f);
    setBusy(btn, true);
    try {
      await api('google', { demo: { name, email }, timeZone: TZ }, { noAuth: true });
      closeDialog($('#googleDemoDialog'));
      googleSignedIn();
    } catch (err) { formError(f, err.message); }
    finally { setBusy(btn, false); }
  });

  async function signOut() {
    try { await api('signout'); } catch (e) { /* signing out locally anyway */ }
    setToken(null);
    clearState();
    pending.after = 'dashboard';
    toast('You are signed out.');
    go('home');
  }

  /* ================= dashboard ================= */
  function renderDashboard() {
    const root = $('#dashRoot');
    const u = state.user;
    if (!u) { root.innerHTML = '<div class="card loading-card">Loading your dashboard…</div>'; return; }
    const w = state.will;
    const t = now();
    const first = (u.name || '').split(/\s+/)[0] || 'there';
    const edit = w && w.status === 'active' ? '<a class="btn btn-secondary" href="#my-will"><svg><use href="#i-edit"/></svg>Edit will</a>' : '';
    let html = `<div class="page-head"><div><h1 tabindex="-1">Welcome, ${esc(first)}</h1><p class="muted">${esc(fmtLong(t))}</p></div>${edit}</div>`;
    if (!w) html += emptyDash();
    else if (w.status === 'delivered') html += deliveredDash(w);
    else html += activeDash(w, t);
    root.innerHTML = html;
    const dial = $('#dashDial', root);
    if (dial && w) {
      const left = Math.max(0, Math.ceil((w.deadline - t) / DAY));
      drawDial(dial, { total: w.checkInDays, reminders: w.reminderDays, left, status: w.status, deliveredAt: w.deliveredAt });
    }
  }

  function activityCard() {
    const t = now();
    const items = state.activity.slice(0, 6).map(a => `<li><span>${esc(a.text)}<time>${esc(relTime(a.at, t))}</time></span></li>`).join('');
    return `<section class="card side-block"><div class="card-head"><h3>Recent activity</h3></div>${items ? `<ul class="activity">${items}</ul>` : '<p class="muted small">Nothing yet.</p>'}</section>`;
  }

  function emptyDash() {
    return `<div class="dash-grid">
      <div class="dash-main">
        <section class="card empty-card">
          <div>
            <h2>Write your will</h2>
            <p>You haven't written your will yet. When you save it, your 90-day timer starts, and we'll remind you twice before anything is ever sent.</p>
            <a class="btn btn-primary btn-lg" href="#my-will"><svg><use href="#i-edit"/></svg>Write my will</a>
          </div>
          <ol class="setup" aria-label="Your progress">
            <li class="done">Create your account</li>
            <li class="done">Confirm your email</li>
            <li class="next">Write your will and choose who receives it</li>
            <li>Check in when we remind you</li>
          </ol>
        </section>
      </div>
      <div class="dash-side">${activityCard()}</div>
    </div>`;
  }

  function deliveredDash(w) {
    const people = w.recipients.map(p => `<li><span class="avatar">${esc(initials(p.name))}</span><span class="p-text"><strong>${esc(p.name)}</strong><span>${esc(p.email)}</span></span><span class="p-note">${p.sentAt ? 'Sent ' + esc(fmtShort(p.sentAt)) : ''}</span></li>`).join('');
    return `<div class="dash-grid">
      <div class="dash-main">
        <section class="card status-card">
          <div class="status-top">
            <svg class="dial" id="dashDial" role="img" aria-label="Will delivered"></svg>
            <div class="status-body">
              <div class="chips"><span class="chip chip-seal">Delivered</span></div>
              <h2>Your will was delivered</h2>
              <p>We didn't hear from you for ${w.checkInDays} days, so on <strong>${esc(fmtDateTime(w.deliveredAt))}</strong> we sent it to ${esc(listNames(w.recipients))}. If you're reading this, please contact them. They may be worried.</p>
              <div class="status-actions"><a class="btn btn-primary btn-lg" href="#my-will"><svg><use href="#i-edit"/></svg>Write a new will</a></div>
            </div>
          </div>
          <ul class="people">${people}</ul>
        </section>
      </div>
      <div class="dash-side">${activityCard()}</div>
    </div>`;
  }

  function activeDash(w, t) {
    const msLeft = w.deadline - t;
    const left = Math.max(0, Math.ceil(msLeft / DAY));
    const remDays = w.reminderDays.slice().sort((a, b) => b - a);
    const urgent = msLeft <= remDays[0] * DAY;
    let chip, title;
    if (msLeft <= 0) { chip = '<span class="chip chip-warn">Sending</span>'; title = 'Your will is being sent'; }
    else if (urgent) { chip = '<span class="chip chip-warn">Reminder sent</span>'; title = `Your will is sent in ${plural(left, 'day')}`; }
    else { chip = '<span class="chip chip-ok">Active</span>'; title = `Safe for ${left} more ${left === 1 ? 'day' : 'days'}`; }

    const rows = remDays.map((d, i) => {
      const at = w.deadline - d * DAY;
      const sent = w.remindersSent.indexOf(d) !== -1;
      const label = i === 0 ? 'First reminder' : (i === remDays.length - 1 ? 'Last reminder' : 'Reminder');
      const st = sent ? '<span class="chip chip-ok">Sent</span>' : (at <= t ? '<span class="chip chip-warn">Due now</span>' : '<span class="chip">Upcoming</span>');
      return `<li><i class="dot dot-seal"></i><span class="sch-text"><strong>${label}</strong><span>${esc(plural(d, 'day'))} before · ${esc(fmtDateTime(at))}</span></span>${st}</li>`;
    }).join('') +
      `<li><i class="dot dot-ring"></i><span class="sch-text"><strong>Delivery to ${esc(plural(w.recipients.length, 'person', 'people'))}</strong><span>${esc(fmtDateTime(w.deadline))}</span></span><span class="chip chip-seal">If no reply</span></li>`;

    const people = w.recipients.map(p => `<li><span class="avatar">${esc(initials(p.name))}</span><span class="p-text"><strong>${esc(p.name)}${p.relation ? ` <span class="muted">· ${esc(p.relation)}</span>` : ''}</strong><span>${esc(p.email)}</span></span><span class="p-note">${p.note ? 'Has a note' : ''}</span></li>`).join('');
    const notes = w.recipients.filter(p => p.note).length;
    const preview = w.message.length > 700 ? w.message.slice(0, 700) + '…' : w.message;

    return `<div class="dash-grid">
      <div class="dash-main">
        <section class="card status-card">
          <div class="status-top">
            <svg class="dial" id="dashDial" role="img" aria-label="${esc(left)} of ${esc(w.checkInDays)} days left before delivery"></svg>
            <div class="status-body">
              <div class="chips">${chip}</div>
              <h2>${esc(title)}</h2>
              <p>If you don't check in, it goes to ${esc(listNames(w.recipients))} on <strong>${esc(fmtDateTime(w.deadline))}</strong>.</p>
              <div class="status-actions">
                <button type="button" class="btn btn-primary btn-lg" data-act="checkin"><svg><use href="#i-check"/></svg>I'm still here</button>
              </div>
              <p class="small muted">Resets your timer to ${w.checkInDays} days. Last check-in ${esc(relTime(w.lastCheckIn, t))}.</p>
            </div>
          </div>
          <ol class="schedule" aria-label="What happens next">${rows}</ol>
        </section>
        <section class="card message-card">
          <div class="card-head">
            <h3>Your message</h3>
            <span class="row"><button type="button" class="link" data-act="preview-saved">Preview email</button><a href="#my-will">Edit</a></span>
          </div>
          <p class="message-preview" dir="auto">${esc(preview)}</p>
          <p class="message-foot">${esc(plural(words(w.message), 'word'))} · ${esc(plural(notes, 'private note'))} · Updated ${esc(fmtDate(w.updatedAt))}</p>
        </section>
      </div>
      <div class="dash-side">
        <section class="card side-block">
          <div class="card-head"><h3>Who receives it</h3><a href="#my-will">Manage</a></div>
          <ul class="people">${people}</ul>
        </section>
        ${activityCard()}
      </div>
    </div>`;
  }

  async function doCheckin(btn) {
    setBusy(btn, true);
    try {
      await api('checkin');
      renderDashboard();
      toast(`Thank you. Your timer is back to ${CONFIG.CHECK_IN_DAYS} days.`);
    } catch (err) {
      if (err.code !== 'auth') toast(err.message, true);
      setBusy(btn, false);
    }
  }

  /* ================= will editor ================= */
  const willForm = $('#willForm');
  const recWrap = $('#recipients');
  const recTpl = $('#recipientTpl');
  const addBtn = $('#addRecipient');
  const msgInput = $('#message');
  let recSeq = 0;
  let editorKey = null;
  let draftTimer = 0;

  const isEditing = () => !!(state.will && state.will.status === 'active');
  const baseKey = () => (isEditing() ? 'w:' + state.will.updatedAt : 'new');
  const draftStoreKey = () => 'amanah-draft:' + (state.user ? state.user.email : '');

  function addRecipient(data) {
    if (recWrap.children.length >= CONFIG.MAX_RECIPIENTS) return null;
    data = data || {};
    const node = recTpl.content.firstElementChild.cloneNode(true);
    const n = recSeq++;
    $$('[data-f]', node).forEach(inp => {
      const f = inp.dataset.f;
      inp.id = `r${n}-${f}`;
      const lab = $(`label[data-for="${f}"]`, node);
      if (lab) lab.htmlFor = inp.id;
      inp.value = data[f] || '';
    });
    recWrap.appendChild(node);
    renumber();
    return node;
  }
  function renumber() {
    const cards = $$('.recipient', recWrap);
    cards.forEach((el, i) => {
      $('.rec-num', el).textContent = 'Person ' + (i + 1);
      $('[data-act="remove"]', el).hidden = cards.length === 1;
    });
    $('#recCount').textContent = `${cards.length} of ${CONFIG.MAX_RECIPIENTS}`;
    addBtn.disabled = cards.length >= CONFIG.MAX_RECIPIENTS;
    updateSummary();
  }
  function fillEditor(src) {
    msgInput.value = src ? src.message || '' : '';
    recWrap.textContent = '';
    const list = src && src.recipients && src.recipients.length ? src.recipients : [{}];
    list.forEach(p => addRecipient(p));
    updateSummary();
  }
  function updateSummary() {
    const n = msgInput.value.length;
    $('#msgCount').textContent = `${n.toLocaleString()} / ${CONFIG.MAX_MESSAGE.toLocaleString()}`;
    $('#sumPeople').textContent = String($$('.recipient', recWrap).length);
    $('#sumWords').textContent = plural(words(msgInput.value), 'word');
  }
  function collectWill() {
    return {
      message: msgInput.value.trim(),
      recipients: $$('.recipient', recWrap).map(el => ({
        name: $('[data-f="name"]', el).value.trim(),
        email: $('[data-f="email"]', el).value.trim().toLowerCase(),
        relation: $('[data-f="relation"]', el).value.trim(),
        note: $('[data-f="note"]', el).value.trim(),
      })),
    };
  }
  function validateWill(d, editing) {
    if (!d.message) return [msgInput, 'Write your will in the message box.'];
    const cards = $$('.recipient', recWrap);
    const own = state.user ? state.user.email : '';
    const seen = {};
    for (let i = 0; i < d.recipients.length; i++) {
      const p = d.recipients[i];
      const emailInput = $('[data-f="email"]', cards[i]);
      if (!p.name) return [$('[data-f="name"]', cards[i]), `Add a name for person ${i + 1}.`];
      if (!EMAIL_RE.test(p.email)) return [emailInput, `Add a valid email address for ${p.name}.`];
      if (p.email === own) return [emailInput, `${p.name} can't use your own email. Reminders come to you, and the will goes to them.`];
      if (seen[p.email]) return [emailInput, `${p.email} is listed twice.`];
      seen[p.email] = true;
    }
    if (!editing && !$('#agree').checked) return [$('#agree'), 'Tick the box to confirm you understand how delivery works.'];
    return null;
  }
  function showWillError(el, msg) {
    const p = $('#willError');
    p.textContent = msg;
    p.hidden = false;
    toast(msg, true);
    if (el) { el.setAttribute('aria-invalid', 'true'); el.focus(); }
  }
  function clearWillError() {
    $('#willError').hidden = true;
    $$('[aria-invalid]', willForm).forEach(el => el.removeAttribute('aria-invalid'));
    $('#agree').removeAttribute('aria-invalid');
  }
  function resetDeleteConfirm() { $('#delWillAsk').hidden = false; $('#delWillConfirm').hidden = true; }

  function loadDraft() { const d = store.get(draftStoreKey()); return d && typeof d === 'object' ? d : null; }
  function clearDraft() { store.del(draftStoreKey()); }
  function saveDraftSoon() {
    clearTimeout(draftTimer);
    draftTimer = setTimeout(() => {
      if (!state.user) return;
      const d = collectWill();
      const empty = !d.message && d.recipients.every(p => !p.name && !p.email && !p.note);
      if (empty) { clearDraft(); return; }
      store.set(draftStoreKey(), Object.assign({ base: editorKey, at: Date.now() }, d));
      $('#draftStatus').textContent = `Draft saved on this device at ${new Date().toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}.`;
    }, 600);
  }

  function openEditor() {
    if (!state.user) return;
    const editing = isEditing();
    $('#editorTitle').textContent = editing ? 'Edit your will' : 'Write your will';
    $('#editorLead').textContent = editing
      ? `Saving counts as a check-in, so your timer goes back to ${CONFIG.CHECK_IN_DAYS} days.`
      : `Take your time. Saving starts your ${CONFIG.CHECK_IN_DAYS}-day timer, and you can change it whenever you like.`;
    $('#agreeRow').hidden = editing;
    $$('.save-btn').forEach(b => { b.textContent = editing ? 'Save changes' : 'Save and start timer'; });
    $('#sumTimer').textContent = editing ? `Resets to ${CONFIG.CHECK_IN_DAYS} days` : 'Starts when you save';
    $('#dangerZone').hidden = !editing;
    resetDeleteConfirm();
    const key = baseKey();
    if (key !== editorKey) {
      editorKey = key;
      const draft = loadDraft();
      if (draft && draft.base === key) {
        fillEditor(draft);
        $('#draftNotice').hidden = false;
      } else {
        if (draft) clearDraft();
        fillEditor(editing ? state.will : null);
        $('#draftNotice').hidden = true;
      }
      $('#agree').checked = false;
      $('#draftStatus').textContent = 'Your draft is saved on this device as you type.';
      clearWillError();
    }
  }

  on(addBtn, 'click', () => {
    const node = addRecipient();
    if (node) { $('[data-f="name"]', node).focus(); saveDraftSoon(); }
  });
  on(recWrap, 'click', e => {
    const b = e.target.closest('[data-act="remove"]');
    if (!b) return;
    b.closest('.recipient').remove();
    renumber();
    saveDraftSoon();
  });
  on(willForm, 'input', () => { updateSummary(); saveDraftSoon(); });
  on('#discardDraft', 'click', () => {
    clearDraft();
    editorKey = null;
    openEditor();
    toast('Draft discarded.');
  });

  bindForm(willForm, async () => {
    clearWillError();
    const editing = isEditing();
    const d = collectWill();
    const problem = validateWill(d, editing);
    if (problem) { showWillError(problem[0], problem[1]); return; }
    const btns = $$('.save-btn');
    setBusy(btns, true);
    try {
      await api('saveWill', { message: d.message, recipients: d.recipients, agreed: editing || $('#agree').checked });
      clearDraft();
      editorKey = null;
      $('#draftNotice').hidden = true;
      toast(editing ? `Saved. Your timer is back to ${CONFIG.CHECK_IN_DAYS} days.` : `Saved. Your ${CONFIG.CHECK_IN_DAYS}-day timer has started.`);
      go('dashboard');
    } catch (err) {
      if (err.code !== 'auth') showWillError(null, err.message);
    } finally {
      setBusy(btns, false);
      if (currentView === 'my-will') openEditor();
    }
  });

  on('#delWillBtn', 'click', () => { $('#delWillAsk').hidden = true; $('#delWillConfirm').hidden = false; $('#delWillYes').focus(); });
  on('#delWillNo', 'click', resetDeleteConfirm);
  on('#delWillYes', 'click', async e => {
    const btn = e.currentTarget;
    setBusy(btn, true);
    try {
      await api('deleteWill');
      clearDraft();
      editorKey = null;
      toast('Your will was deleted. Nothing will be sent.');
      go('dashboard');
    } catch (err) { if (err.code !== 'auth') toast(err.message, true); }
    finally { setBusy(btn, false); }
  });

  /* preview */
  function openPreview(src) {
    let people = (src.recipients || []).filter(p => p.name || p.email);
    if (!people.length) people = [{ name: 'Your family', email: '', note: '' }];
    const sel = $('#previewWho');
    sel.innerHTML = people.map((p, i) => `<option value="${i}">${esc(p.name || p.email || 'Person ' + (i + 1))}</option>`).join('');
    const show = () => {
      const p = people[Number(sel.value) || 0];
      const m = mailFor('delivery', {
        person: { name: p.name || 'there', email: p.email, note: p.note },
        ownerName: state.user ? state.user.name : 'You',
        message: src.message || '(Your message will appear here.)',
        lastCheckIn: (state.will && state.will.lastCheckIn) || now(),
      });
      $('#pvTo').textContent = 'To: ' + (p.email || 'their email address');
      $('#pvSubject').textContent = m.subject;
      $('#pvBody').textContent = m.body;
    };
    sel.onchange = show;
    show();
    openDialog('previewDialog');
  }
  on('#previewBtn', 'click', () => openPreview(collectWill()));

  /* ================= account ================= */
  function renderAccount() {
    const u = state.user;
    if (!u) return;
    if (document.activeElement !== $('#acName')) $('#acName').value = u.name;
    $('#acEmail').value = u.email;
    $('#pwUser').value = u.email;
    $('#acTz').textContent = u.timeZone || 'UTC';
    const btn = $('#useDeviceTz');
    btn.hidden = (u.timeZone || 'UTC') === TZ;
    btn.textContent = `Use this device's time zone (${TZ})`;

    const hasPw = !!u.hasPassword;
    setText('#acMethod', u.google ? (hasPw ? 'Google, or your email and password' : 'Google') : 'Email and password');
    const intro = $('#pwIntro');
    if (intro) intro.hidden = hasPw;
    const cur = $('#pwCurrentField');
    if (cur) cur.hidden = !hasPw;
    setText('#pwNewLabel', hasPw ? 'New password' : 'Password');
    setText('#pwSubmit', hasPw ? 'Change password' : 'Add password');
    setText('#delLabel', hasPw ? 'Enter your password to confirm' : 'Type your email address to confirm');
    const del = $('#delPassword');
    if (del) {
      if (del.type !== (hasPw ? 'password' : 'email')) { del.value = ''; del.type = hasPw ? 'password' : 'email'; }
      del.autocomplete = hasPw ? 'current-password' : 'off';
    }
  }

  bindForm('#profileForm', async f => {
    clearFormError(f);
    const name = $('#acName').value.trim();
    if (!name) return formError(f, 'Enter your name.', $('#acName'));
    const btn = $('button[type="submit"]', f);
    setBusy(btn, true);
    try { await api('updateProfile', { name, timeZone: state.user.timeZone }); renderAccount(); toast('Profile saved.'); }
    catch (err) { if (err.code !== 'auth') formError(f, err.message); }
    finally { setBusy(btn, false); }
  });
  on('#useDeviceTz', 'click', async e => {
    const btn = e.currentTarget;
    setBusy(btn, true);
    try { await api('updateProfile', { name: state.user.name, timeZone: TZ }); toast(`Emails now use ${TZ}.`); }
    catch (err) { if (err.code !== 'auth') toast(err.message, true); }
    finally { setBusy(btn, false); renderAccount(); }
  });

  bindForm('#passwordForm', async f => {
    clearFormError(f);
    const hadPw = !!(state.user && state.user.hasPassword);
    const current = $('#pwCurrent').value;
    const password = $('#pwNew').value;
    if (hadPw && !current) return formError(f, 'Enter your current password.', $('#pwCurrent'));
    if (password.length < CONFIG.MIN_PASSWORD) return formError(f, `Use at least ${CONFIG.MIN_PASSWORD} characters for your password.`, $('#pwNew'));
    const btn = $('button[type="submit"]', f);
    setBusy(btn, true);
    try {
      await api('changePassword', { current, password });
      f.reset();
      toast(hadPw ? 'Password changed. Other devices were signed out.' : 'Password added. You can now also sign in with your email.');
    } catch (err) { if (err.code !== 'auth') formError(f, err.message); }
    finally { setBusy(btn, false); renderAccount(); }
  });

  on('#signoutAll', 'click', async e => {
    const btn = e.currentTarget;
    setBusy(btn, true);
    try { await api('signoutAll'); } catch (err) { /* continue locally */ }
    setBusy(btn, false);
    setToken(null);
    clearState();
    toast('You are signed out on every device.');
    go('signin');
  });

  bindForm('#deleteForm', async f => {
    clearFormError(f);
    const hasPw = !!(state.user && state.user.hasPassword);
    const value = $('#delPassword').value.trim();
    if (!value) return formError(f, hasPw ? 'Enter your password to confirm.' : 'Type your email address to confirm.', $('#delPassword'));
    if (!$('#delConfirm').checked) return formError(f, "Tick the box to confirm you understand this can't be undone.", $('#delConfirm'));
    const btn = $('button[type="submit"]', f);
    setBusy(btn, true);
    try {
      await api('deleteAccount', hasPw ? { password: $('#delPassword').value } : { confirmEmail: value });
      f.reset();
      clearDraft();
      setToken(null);
      clearState();
      toast('Your account was deleted.');
      go('home');
    } catch (err) { if (err.code !== 'auth') formError(f, err.message); }
    finally { setBusy(btn, false); }
  });

  /* ================= check-in from a reminder email ================= */
  function renderCheckinEmpty() {
    $('#checkinRoot').innerHTML = `<div class="card result-card">
      <span class="result-ico"><svg><use href="#i-mail"/></svg></span>
      <h1 tabindex="-1">Checking in from an email?</h1>
      <p>Open the <strong>I'm still here</strong> link from your latest reminder again, or sign in and check in from your dashboard.</p>
      <a class="btn btn-primary" href="${token ? '#dashboard' : '#signin'}">${token ? 'Go to dashboard' : 'Sign in'}</a>
    </div>`;
  }
  async function handleCheckinKey(key) {
    const root = $('#checkinRoot');
    root.innerHTML = '<div class="card result-card"><p>Checking your link…</p></div>';
    try { history.replaceState(null, '', location.pathname + '#checked-in'); } catch (e) { /* ignore */ }
    showView('checkin', 'checked-in');
    try {
      const r = await api('checkinLink', { key }, { noAuth: true });
      const first = String(r.name || '').split(/\s+/)[0];
      root.innerHTML = `<div class="card result-card">
        <span class="result-ico"><svg><use href="#i-check"/></svg></span>
        <h1 tabindex="-1">Thank you${first ? ', ' + esc(first) : ''}. You're checked in.</h1>
        <p>Your will stays private. The next deadline is <strong>${esc(fmtDateTime(r.deadline))}</strong>, and we'll remind you before then.</p>
        <a class="btn btn-primary" href="${token ? '#dashboard' : '#signin'}">${token ? 'Go to dashboard' : 'Sign in to your account'}</a>
      </div>`;
      if (token) { try { await api('me'); } catch (e) { /* ignore */ } }
    } catch (err) {
      root.innerHTML = `<div class="card result-card">
        <span class="result-ico bad"><svg><use href="#i-x"/></svg></span>
        <h1 tabindex="-1">This link didn't work</h1>
        <p>${esc(err.message)}</p>
        <a class="btn btn-primary" href="${token ? '#dashboard' : '#signin'}">${token ? 'Go to dashboard' : 'Sign in'}</a>
      </div>`;
    }
    const h = $('h1', root);
    if (h) h.focus({ preventScroll: true });
  }

  /* ================= demo inbox ================= */
  const inbox = $('#inbox');
  const inboxScrim = $('#inboxScrim');
  function updateBadge() {
    if (!DEMO) return;
    const n = Demo.unread();
    const b = $('#inboxBadge');
    if (b) { b.hidden = n === 0; b.textContent = String(n); }
    if (inbox && !inbox.hidden) renderInbox();
  }
  function pulseInbox() {
    const b = $('#inboxBtn');
    if (!b || reduceMotion || !b.animate) return;
    b.animate([{ transform: 'scale(1)' }, { transform: 'scale(1.18)' }, { transform: 'scale(1)' }], { duration: 500, iterations: 2 });
  }
  function mailItem(m, i) {
    const code = m.code
      ? `<div class="ib-code"><strong>${esc(m.code)}</strong><button type="button" class="btn btn-primary btn-sm" data-use-code="${esc(m.code)}" data-purpose="${esc(m.purpose)}">Use this code</button></div>`
      : '';
    const link = m.key ? `<button type="button" class="btn btn-primary btn-sm" data-checkin-key="${esc(m.key)}">Click “I'm still here”</button>` : '';
    return `<li><details class="${m.read ? '' : 'unread'}"${i === 0 && !m.read ? ' open' : ''}>
      <summary><span class="ib-subj">${esc(m.subject)}</span><span class="ib-meta">To ${esc(m.to)} · ${esc(fmtDateTime(m.at))}</span></summary>
      ${code}<div class="ib-body" dir="auto">${esc(m.body)}</div>${link}
    </details></li>`;
  }
  function renderInbox() {
    const mails = Demo.outbox.slice(0, 40);
    $('#inboxList').innerHTML = mails.map(mailItem).join('') || '<li class="empty">No emails yet. Create an account, or sign in and skip ahead in time to see reminders.</li>';
    $('#demoDate').textContent = fmtDate(Demo.now());
    const off = $('#demoOffset');
    off.hidden = !Demo.offset;
    off.textContent = '+' + plural(Demo.offset, 'day');
  }
  function openInbox() {
    if (!DEMO) return;
    renderInbox();
    inbox.hidden = false;
    inboxScrim.hidden = false;
    Demo.markRead();
    $('#inboxBadge').hidden = true;
    $('#inboxClose').focus();
  }
  function closeInbox() {
    if (!inbox || inbox.hidden) return;
    inbox.hidden = true;
    inboxScrim.hidden = true;
    $('#inboxBtn').focus();
  }
  if (DEMO) {
    on('#inboxBtn', 'click', openInbox);
    on('#inboxClose', 'click', closeInbox);
    on(inboxScrim, 'click', closeInbox);
    on(inbox, 'click', async e => {
      const skip = e.target.closest('[data-skip]');
      if (skip) {
        if (skip.dataset.skip === 'reset') {
          Demo.reset();
          setToken(null);
          clearState();
          editorKey = null;
          renderInbox();
          updateBadge();
          toast('Demo reset to the example account.');
          closeInbox();
          go('home');
          return;
        }
        const days = Number(skip.dataset.skip);
        const n = Demo.skip(days);
        renderInbox();
        updateBadge();
        Demo.markRead();
        toast(n ? `${plural(n, 'new email')} in the inbox.` : `Skipped ${plural(days, 'day')}. No new emails.`);
        if (token) {
          try { await api('me'); } catch (err) { return; }
          if (currentView === 'dashboard') renderDashboard();
          if (currentView === 'my-will') openEditor();
        }
        drawDial($('#heroDial'), { total: 90, left: 62, status: 'active' });
        return;
      }
      const use = e.target.closest('[data-use-code]');
      if (use) {
        const input = use.dataset.purpose === 'reset' ? $('#resetCode') : $('#verifyCode');
        input.value = use.dataset.useCode;
        closeInbox();
        input.focus();
        return;
      }
      const ck = e.target.closest('[data-checkin-key]');
      if (ck) { closeInbox(); handleCheckinKey(ck.dataset.checkinKey); }
    });
  }

  /* ================= global clicks ================= */
  document.addEventListener('click', e => {
    const t = e.target;
    const pw = t.closest('.pw-toggle');
    if (pw) {
      const input = pw.previousElementSibling;
      const show = input.type === 'password';
      input.type = show ? 'text' : 'password';
      pw.setAttribute('aria-pressed', String(show));
      pw.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
      $('use', pw).setAttribute('href', show ? '#i-eye-off' : '#i-eye');
      return;
    }
    const dlgBtn = t.closest('[data-dialog]');
    if (dlgBtn) { openDialog(dlgBtn.dataset.dialog); return; }
    if (t.closest('[data-open-inbox]')) { openInbox(); return; }
    const act = t.closest('[data-act]');
    if (!act) return;
    const a = act.dataset.act;
    if (a === 'signout') signOut();
    else if (a === 'demo-login') demoLogin();
    else if (a === 'google-demo') openGoogleDemo();
    else if (a === 'resend') resend(act.dataset.purpose);
    else if (a === 'checkin') doCheckin(act);
    else if (a === 'preview-saved' && state.will) openPreview(state.will);
  });
  document.addEventListener('input', e => { if (e.target.hasAttribute && e.target.hasAttribute('aria-invalid')) e.target.removeAttribute('aria-invalid'); });
  document.addEventListener('change', e => { if (e.target.type === 'checkbox') e.target.removeAttribute('aria-invalid'); });
  $$('dialog').forEach(d => {
    $$('[data-close]', d).forEach(b => b.addEventListener('click', () => closeDialog(d)));
    d.addEventListener('click', e => { if (e.target === d) closeDialog(d); });
  });
  $$('.code-input').forEach(inp => inp.addEventListener('input', () => { inp.value = inp.value.replace(/\D/g, '').slice(0, 6); }));

  /* ================= start ================= */
  function fillMock() {
    const deadline = Date.now() + 62 * DAY;
    const set = (k, v) => $$(`[data-mock="${k}"]`).forEach(el => { el.textContent = v; });
    set('deadline', fmtDate(deadline));
    set('deadline-short', fmtShort(deadline));
    set('r1', fmtShort(deadline - 15 * DAY));
    set('r2', fmtShort(deadline - DAY));
  }

  async function init() {
    $$('.year').forEach(el => { el.textContent = String(new Date().getFullYear()); });
    $$('.tz-name').forEach(el => { el.textContent = TZ; });
    if (DEMO) {
      document.body.classList.add('is-demo');
      ['#demoBanner', '#inboxBtn'].forEach(sel => { const el = $(sel); if (el) el.hidden = false; });
      updateBadge();
    }
    // Decoration and extras must never stop the page from working
    try {
      drawDial($('#heroDial'), { total: 90, left: 62, status: 'active', animate: true });
      drawDial($('#authDial'), { total: 90, left: 62, status: 'active' });
      fillMock();
    } catch (e) { if (window.console) console.warn(e); }
    try { setupGoogle(); } catch (e) { hideGoogle(); }

    let key = null;
    try { key = new URLSearchParams(location.search).get('checkin'); } catch (e) { key = null; }
   try {
  const { data, error } = await supabaseClient.auth.getSession();

  if (error) throw error;

  if (data.session && data.session.user) {
    await loadSupabaseState(data.session.user);
  } else {
    setToken(null);
    clearState();
  }
} catch (e) {
  console.warn('Session restore failed:', e);
}
    window.addEventListener('hashchange', route);
    if (key) { await handleCheckinKey(key); return; }
    route();
  }

  init();
})();