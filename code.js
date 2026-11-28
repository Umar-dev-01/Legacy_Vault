/**
 * Amanah · backend (Google Apps Script + Google Sheets)
 * ------------------------------------------------------------------
 * - Accounts: sign up, email verification code, sign in, password reset
 * - Passwords stored as salted HMAC-SHA256 hashes with a secret pepper
 * - Sessions: random tokens, stored hashed, 30 days
 * - Wills: reminders 15 days and 1 day before the deadline, delivery
 *   to every recipient after 90 days without a check-in
 *
 * Setup steps are in SETUP.md. Run setup() once from the editor.
 * ------------------------------------------------------------------ */

const CONFIG = {
  SITE_NAME: 'Amanah',
  SITE_URL: 'https://your-site.netlify.app/', // ← your website address, ending with /
  GOOGLE_CLIENT_ID: '', // ← for "Continue with Google" (SETUP.md, step 8). Same value as in script.js
  CHECK_IN_DAYS: 90,
  REMINDER_DAYS: [15, 1],
  MAX_RECIPIENTS: 10,
  MAX_MESSAGE: 15000,
  MAX_NOTE: 1500,
  MIN_PASSWORD: 8,
  HASH_ROUNDS: 1000,        // password hashing work factor
  SESSION_DAYS: 30,
  CODE_MINUTES: 15,
  CODE_ATTEMPTS: 5,
  CODE_RESEND_SECONDS: 60,
  LOGIN_FAILS: 5,           // wrong passwords before a pause
  LOGIN_LOCK_MINUTES: 15,
  UNVERIFIED_DAYS: 7,       // unconfirmed sign-ups are deleted after this
  RESERVED_QUOTA: 25,       // daily emails held back for reminders and deliveries
};

/* Testing only (SETUP.md, step 7) */
const TEST_EMAIL = 'you@example.com';
const TEST_SKIP_DAYS = 76;

const DAY_MS = 24 * 60 * 60 * 1000;
const EMAIL_RE = /^[A-Za-z0-9][A-Za-z0-9._%+'-]*@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}$/;
const TABLES = {
  Users: ['id', 'email', 'status', 'createdAt', 'timeZone', 'passHash', 'salt', 'codeHash', 'codePurpose', 'codeExpires', 'codeAttempts', 'data'],
  Sessions: ['tokenHash', 'userId', 'createdAt', 'expiresAt'],
  Wills: ['id', 'userId', 'status', 'createdAt', 'updatedAt', 'lastCheckIn', 'deadline', 'deliveredAt', 'remindersSent', 'linkHashes', 'data'],
};

class UserError extends Error {
  constructor(message, code) { super(message); this.code = code || ''; }
}
const AUTH_ERROR = 'Your session has ended. Please sign in again.';

/* ================= Run once from the editor ================= */
function setup() {
  Object.keys(TABLES).forEach(table_);
  pepper_();
  ScriptApp.getProjectTriggers().forEach(t => {
    if (t.getHandlerFunction() === 'hourlyCheck') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('hourlyCheck').timeBased().everyHours(1).create();
  Logger.log('Setup done. Tabs: Users, Sessions, Wills. Emails left today: ' + MailApp.getRemainingDailyQuota());
}

/* ================= Web app ================= */
function doGet() {
  return json_({ ok: true, service: CONFIG.SITE_NAME });
}

function doPost(e) {
  let out;
  try {
    const body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    const handler = ACTIONS[body.action];
    if (!handler) throw new UserError('Unknown request.');
    out = body.action === 'me' ? handler(body) : locked_(handler, body);
  } catch (err) {
    if (err instanceof UserError) {
      out = { ok: false, error: err.message, code: err.code };
    } else {
      console.error(err && err.stack ? err.stack : err);
      out = { ok: false, error: 'Something went wrong on our side. Please try again in a minute.' };
    }
  }
  return json_(out);
}

const ACTIONS = {
  signup: signup_,
  verify: verify_,
  resend: resend_,
  signin: signin_,
  forgot: forgot_,
  reset: reset_,
  google: google_,
  me: b => state_(auth_(b).user),
  saveWill: saveWill_,
  checkin: checkin_,
  checkinLink: checkinLink_,
  deleteWill: deleteWill_,
  updateProfile: updateProfile_,
  changePassword: changePassword_,
  signout: signout_,
  signoutAll: signoutAll_,
  deleteAccount: deleteAccount_,
};

/* ================= Account actions ================= */
function signup_(b) {
  const name = text_(b.name, 80);
  const email = email_(b.email);
  const password = password_(b.password);
  if (!name) throw new UserError('Enter your name.');
  let u = userByEmail_(email);
  if (u && u.status === 'active') throw new UserError('An account with this email already exists. Sign in instead.');
  const isNew = !u;
  if (!u) {
    u = {
      id: 'u_' + randomId_(),
      email: email,
      status: 'unverified',
      createdAt: Date.now(),
      data: { name: name, log: [] },
    };
  }
  u.data.name = name;
  u.timeZone = cleanTz_(b.timeZone);
  setPassword_(u, password);
  checkQuota_();
  if (!sendCode_(u, 'verify', isNew)) write_('Users', u); // code from a minute ago still works
  return { ok: true, needsVerify: true, email: email };
}

function verify_(b) {
  const u = userByEmail_(email_(b.email));
  if (!u) throw new UserError("We couldn't find that account. Check the email address.");
  checkCode_(u, 'verify', b.code);
  if (u.status === 'unverified') {
    u.status = 'active';
    log_(u, 'Account created');
  }
  write_('Users', u);
  return state_(u, newSession_(u));
}

function resend_(b) {
  const email = email_(b.email);
  const u = userByEmail_(email);
  const purpose = b.purpose === 'reset' ? 'reset' : 'verify';
  if (u && ((purpose === 'verify' && u.status === 'unverified') || (purpose === 'reset' && u.status === 'active'))) {
    checkQuota_();
    sendCode_(u, purpose, false);
  }
  return { ok: true }; // same answer either way, so nobody can test which emails have accounts
}

function signin_(b) {
  const email = email_(b.email);
  const cache = CacheService.getScriptCache();
  const failKey = 'fail_' + key_(email);
  const fails = Number(cache.get(failKey) || 0);
  if (fails >= CONFIG.LOGIN_FAILS) {
    throw new UserError('Too many wrong passwords. Wait ' + CONFIG.LOGIN_LOCK_MINUTES + ' minutes or reset your password.');
  }
  const u = userByEmail_(email);
  if (u && !u.passHash) {
    throw new UserError('This account uses Google sign-in. Choose Continue with Google, or set a password with "Forgot password?".');
  }
  if (!u || !same_(hashPassword_(String(b.password || ''), u.salt), u.passHash)) {
    cache.put(failKey, String(fails + 1), CONFIG.LOGIN_LOCK_MINUTES * 60);
    throw new UserError('Email or password is incorrect.');
  }
  cache.remove(failKey);
  if (u.status === 'unverified') {
    checkQuota_();
    sendCode_(u, 'verify', false);
    return { ok: true, needsVerify: true, email: u.email };
  }
  return state_(u, newSession_(u));
}

function forgot_(b) {
  const u = userByEmail_(email_(b.email));
  if (u && u.status === 'active') {
    checkQuota_();
    sendCode_(u, 'reset', false);
  }
  return { ok: true };
}

function reset_(b) {
  const u = userByEmail_(email_(b.email));
  if (!u || u.status !== 'active') throw new UserError("That code isn't right. Use the code from our latest email.");
  checkCode_(u, 'reset', b.code);
  setPassword_(u, password_(b.password));
  log_(u, 'Password reset');
  write_('Users', u);
  killSessions_(u.id, '');
  CacheService.getScriptCache().remove('fail_' + key_(u.email));
  try { sendPasswordChanged_(u); } catch (err) { console.error(err); }
  return state_(u, newSession_(u));
}

// "Continue with Google": the browser sends the ID token Google gave it. We ask Google
// to confirm the token, check it was issued for our client ID, then sign in or create the account.
function google_(b) {
  if (!CONFIG.GOOGLE_CLIENT_ID) throw new UserError('Google sign-in is not set up yet. Use your email instead.');
  const p = verifyGoogle_(String(b.credential || ''));
  const email = email_(p.email);
  let u = userByEmail_(email);
  if (u && u.status === 'unverified') {
    // Google proved this person owns the email. Drop the unconfirmed password in case someone else set it.
    u.status = 'active';
    u.passHash = '';
    u.salt = '';
    clearCode_(u);
    log_(u, 'Account created with Google');
  } else if (!u) {
    u = {
      id: 'u_' + randomId_(),
      email: email,
      status: 'active',
      createdAt: Date.now(),
      timeZone: cleanTz_(b.timeZone),
      passHash: '',
      salt: '',
      data: { name: text_(p.name, 80) || email.split('@')[0], log: [] },
    };
    clearCode_(u);
    log_(u, 'Account created with Google');
  }
  u.data.google = String(p.sub || '');
  write_('Users', u);
  CacheService.getScriptCache().remove('fail_' + key_(email));
  return state_(u, newSession_(u));
}

function verifyGoogle_(credential) {
  const failed = 'Google sign-in failed. Please try again, or use your email.';
  if (!credential || credential.length > 4096) throw new UserError(failed);
  const res = UrlFetchApp.fetch('https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(credential), { muteHttpExceptions: true });
  if (res.getResponseCode() !== 200) throw new UserError(failed);
  const p = parse_(res.getContentText(), {});
  const issuerOk = p.iss === 'accounts.google.com' || p.iss === 'https://accounts.google.com';
  const verified = p.email_verified === true || p.email_verified === 'true';
  if (p.aud !== CONFIG.GOOGLE_CLIENT_ID || !issuerOk || Number(p.exp) * 1000 < Date.now() || !p.email || !verified) {
    throw new UserError(failed);
  }
  return p;
}

function updateProfile_(b) {
  const a = auth_(b);
  const u = a.user;
  const name = text_(b.name, 80);
  if (!name) throw new UserError('Enter your name.');
  u.data.name = name;
  if (b.timeZone) u.timeZone = cleanTz_(b.timeZone);
  write_('Users', u);
  const w = willOf_(u.id);
  if (w && w.status === 'active') { w.data.ownerName = name; write_('Wills', w); }
  return state_(u);
}

function changePassword_(b) {
  const a = auth_(b);
  const u = a.user;
  const had = !!u.passHash; // accounts made with Google can add a password here
  if (had && !same_(hashPassword_(String(b.current || ''), u.salt), u.passHash)) throw new UserError('Your current password is incorrect.');
  setPassword_(u, password_(b.password));
  log_(u, had ? 'Password changed' : 'Password added');
  write_('Users', u);
  killSessions_(u.id, a.session.tokenHash);
  try { sendPasswordChanged_(u); } catch (err) { console.error(err); }
  return state_(u);
}

function signout_(b) {
  const token = String(b.token || '');
  if (!token) return { ok: true };
  const h = sha_(token);
  const s = readAll_('Sessions').find(x => x.tokenHash === h);
  if (s) { s.expiresAt = 0; write_('Sessions', s); }
  return { ok: true };
}

function signoutAll_(b) {
  const a = auth_(b);
  killSessions_(a.user.id, '');
  return { ok: true };
}

function deleteAccount_(b) {
  const a = auth_(b);
  const u = a.user;
  if (u.passHash) {
    if (!same_(hashPassword_(String(b.password || ''), u.salt), u.passHash)) throw new UserError('Your password is incorrect.');
  } else if (String(b.confirmEmail || '').trim().toLowerCase() !== u.email) {
    throw new UserError('Type your email address exactly to confirm.');
  }
  readAll_('Wills').filter(w => w.userId === u.id).forEach(w => { wipeWill_(w, 'deleted'); write_('Wills', w); });
  killSessions_(u.id, '');
  u.status = 'deleted';
  u.email = '';
  u.passHash = '';
  u.salt = '';
  clearCode_(u);
  u.data = { name: '', log: [] };
  write_('Users', u);
  return { ok: true };
}

/* ================= Will actions ================= */
function saveWill_(b) {
  const u = auth_(b).user;
  const data = cleanWill_(b, u);
  let w = willOf_(u.id);
  if (w && w.status === 'active') {
    w.data.ownerName = u.data.name;
    w.data.message = data.message;
    w.data.recipients = data.recipients;
    w.updatedAt = Date.now();
    checkIn_(w);
    write_('Wills', w);
    log_(u, 'Will updated. Timer reset to ' + CONFIG.CHECK_IN_DAYS + ' days.');
  } else {
    if (!b.agreed) throw new UserError('Tick the box to confirm you understand how delivery works.');
    if (w) { wipeWill_(w, 'archived'); write_('Wills', w); }
    w = {
      id: 'w_' + randomId_(),
      userId: u.id,
      status: 'active',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      deliveredAt: 0,
      linkHashes: [],
      data: { ownerName: u.data.name, ownerEmail: u.email, message: data.message, recipients: data.recipients },
    };
    checkIn_(w);
    write_('Wills', w);
    log_(u, 'Will saved. Your ' + CONFIG.CHECK_IN_DAYS + '-day timer started.');
  }
  write_('Users', u);
  return state_(u);
}

function checkin_(b) {
  const u = auth_(b).user;
  const w = willOf_(u.id);
  if (!w || w.status !== 'active') throw new UserError('There is no active will to check in for.');
  checkIn_(w);
  write_('Wills', w);
  log_(u, 'Checked in. Timer reset to ' + CONFIG.CHECK_IN_DAYS + ' days.');
  write_('Users', u);
  return state_(u);
}

// From the "I'm still here" button in a reminder email. Works without signing in,
// and can only reset the timer.
function checkinLink_(b) {
  const parts = String(b.key || '').split('.');
  const w = parts.length === 2 ? readAll_('Wills').find(x => x.id === parts[0]) : null;
  const ok = w && w.linkHashes.indexOf(sha_(parts[1])) !== -1;
  if (!ok) throw new UserError('This link has expired. Sign in to check in from your dashboard.');
  if (w.status !== 'active') throw new UserError('This will is no longer active.');
  checkIn_(w);
  write_('Wills', w);
  const u = readAll_('Users').find(x => x.id === w.userId);
  if (u) { log_(u, 'Checked in from a reminder email.'); write_('Users', u); }
  return { ok: true, name: w.data.ownerName, deadline: w.deadline };
}

function deleteWill_(b) {
  const u = auth_(b).user;
  const w = willOf_(u.id);
  if (w) {
    wipeWill_(w, 'deleted');
    write_('Wills', w);
    log_(u, 'Will deleted.');
    write_('Users', u);
  }
  return state_(u);
}

/* ================= Hourly check (time trigger) ================= */
function hourlyCheck() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(60000)) return;
  try {
    const now = Date.now();
    const users = readAll_('Users');
    const byId = {};
    users.forEach(u => { byId[u.id] = u; });

    users.forEach(u => {
      if (u.status === 'unverified' && now - u.createdAt > CONFIG.UNVERIFIED_DAYS * DAY_MS) {
        u.status = 'deleted'; u.email = ''; u.passHash = ''; u.salt = ''; clearCode_(u); u.data = { name: '', log: [] };
        write_('Users', u);
      }
    });

    readAll_('Wills').forEach(w => {
      try { processWill_(w, byId[w.userId], now); }
      catch (err) { console.error('Will ' + w.id + ': ' + (err && err.stack ? err.stack : err)); }
    });

    cleanSessions_(now);
  } finally {
    lock.releaseLock();
  }
}

function processWill_(w, u, now) {
  if (w.status !== 'active') return;
  const left = w.deadline - now;
  if (left <= 0) {
    deliver_(w, u, now);
    return;
  }
  const due = CONFIG.REMINDER_DAYS.filter(d => left <= d * DAY_MS && w.remindersSent.indexOf(d) === -1);
  if (!due.length || MailApp.getRemainingDailyQuota() < 1) return;
  const raw = randomId_() + randomId_();
  w.linkHashes.push(sha_(raw));
  if (w.linkHashes.length > 3) w.linkHashes.shift();
  sendReminder_(w, left, w.id + '.' + raw);
  w.remindersSent = w.remindersSent.concat(due);
  write_('Wills', w);
  if (u) { log_(u, 'Reminder sent: ' + Math.max(1, Math.ceil(left / DAY_MS)) + ' days left.'); write_('Users', u); }
}

function deliver_(w, u, now) {
  const waiting = w.data.recipients.filter(p => !p.sentAt);
  if (MailApp.getRemainingDailyQuota() < waiting.length + 1) return; // not enough emails left today; try next hour
  waiting.forEach(p => {
    sendDelivery_(w, p);
    p.sentAt = Date.now();
    write_('Wills', w); // saved per person, so nobody gets a second copy if something fails halfway
  });
  w.status = 'delivered';
  w.deliveredAt = now;
  w.linkHashes = [];
  write_('Wills', w);
  if (u) { log_(u, 'Will delivered to ' + people_(w.data.recipients.length) + '.'); write_('Users', u); }
  try { sendDelivered_(w); } catch (err) { console.error(err); }
}

function cleanSessions_(now) {
  const sh = table_('Sessions');
  const rows = readAll_('Sessions');
  let removed = 0;
  for (let i = rows.length - 1; i >= 0 && removed < 300; i--) {
    if (!rows[i].expiresAt || rows[i].expiresAt < now) { sh.deleteRow(rows[i]._row); removed++; }
  }
}

/* ================= Emails ================= */
// Returns false (and sends nothing) if a code went to this address in the last minute.
function sendCode_(u, purpose, force) {
  const cache = CacheService.getScriptCache();
  const k = 'code_' + key_(u.email);
  if (!force && cache.get(k)) return false;
  const code = sixDigits_();
  u.codeHash = codeHash_(u.id, purpose, code);
  u.codePurpose = purpose;
  u.codeExpires = Date.now() + CONFIG.CODE_MINUTES * 60 * 1000;
  u.codeAttempts = 0;
  write_('Users', u);
  cache.put(k, '1', CONFIG.CODE_RESEND_SECONDS);
  const reset = purpose === 'reset';
  mail_({
    to: u.email,
    subject: code + (reset ? ' is your Amanah password reset code' : ' is your Amanah verification code'),
    heading: reset ? 'Reset your password' : 'Confirm your email',
    parts: [
      { text: 'Hi ' + u.data.name + ',' },
      { text: reset ? 'Use this code to choose a new password:' : 'Use this code to confirm your email address:' },
      {
        html: '<p style="margin:6px 0 20px;font-size:32px;font-weight:bold;letter-spacing:8px;color:#0F5B4A">' + code + '</p>',
        plain: code,
      },
      { text: 'The code works for ' + CONFIG.CODE_MINUTES + ' minutes.' },
    ],
    foot: "If you didn't ask for this code, you can ignore this email. Your account is safe.",
  });
  return true;
}

function sendReminder_(w, leftMs, linkKey) {
  const last = leftMs <= DAY_MS;
  const days = Math.max(1, Math.ceil(leftMs / DAY_MS));
  const tz = ownerTz_(w);
  mail_({
    to: w.data.ownerEmail,
    subject: last ? 'Last reminder: your will is sent within 24 hours' : days + ' days left: are you still here?',
    heading: last ? 'Your will is sent within 24 hours' : 'Are you still here?',
    parts: [
      { text: 'Hi ' + w.data.ownerName + ',' },
      { text: "If we don't hear from you, your will goes to " + names_(w.data.recipients) + ' on ' + fmt_(w.deadline, tz) + '.' },
      { text: "If you're still here, click the button below and you get another " + CONFIG.CHECK_IN_DAYS + " days. You don't need to sign in." },
    ],
    button: { label: "I'm still here", url: CONFIG.SITE_URL + '?checkin=' + encodeURIComponent(linkKey) + '#checked-in' },
    after: [{ text: 'Want to change your will first? Sign in at ' + CONFIG.SITE_URL + '#dashboard' }],
    foot: 'You last checked in on ' + fmt_(w.lastCheckIn, tz) + '. Add this address to your contacts so our reminders never land in spam.',
  });
}

function sendDelivery_(w, p) {
  const parts = [
    { text: 'Dear ' + p.name + ',' },
    { text: w.data.ownerName + ' wrote the message below and asked ' + CONFIG.SITE_NAME + ' to send it to you if they stopped responding. They last checked in on ' + fmt_(w.lastCheckIn, ownerTz_(w)) + ' and did not answer our reminders after that.' },
    { text: "We're sorry if this reaches you at a difficult time." },
    quote_(w.data.message),
  ];
  if (p.note) {
    parts.push({ html: '<p style="margin:8px 0;font-weight:bold">A note just for you</p>', plain: 'A note just for you:' });
    parts.push(quote_(p.note));
  }
  mail_({
    to: p.email,
    subject: 'A message from ' + w.data.ownerName,
    heading: 'A message from ' + w.data.ownerName,
    parts: parts,
    foot: 'This message is not a legal will. If you believe ' + w.data.ownerName + ' is safe, please contact them directly.',
  });
}

function sendDelivered_(w) {
  mail_({
    to: w.data.ownerEmail,
    subject: 'Your will has been delivered',
    heading: 'Your will has been delivered',
    parts: [
      { text: 'Hi ' + w.data.ownerName + ',' },
      { text: "We didn't hear from you for " + CONFIG.CHECK_IN_DAYS + ' days, so on ' + fmt_(w.deliveredAt, ownerTz_(w)) + ' your will was sent to ' + names_(w.data.recipients) + '.' },
      { text: "If you're reading this, please contact them. They may be worried." },
    ],
    button: { label: 'Open my dashboard', url: CONFIG.SITE_URL + '#dashboard' },
  });
}

function sendPasswordChanged_(u) {
  if (MailApp.getRemainingDailyQuota() <= CONFIG.RESERVED_QUOTA) return;
  mail_({
    to: u.email,
    subject: 'Your Amanah password was changed',
    heading: 'Your password was changed',
    parts: [
      { text: 'Hi ' + u.data.name + ',' },
      { text: 'The password for your ' + CONFIG.SITE_NAME + ' account was just changed, and other devices were signed out.' },
    ],
    button: { label: 'Reset my password', url: CONFIG.SITE_URL + '#forgot' },
    foot: "If this was you, you don't need to do anything.",
  });
}

/* ================= Email layout ================= */
function mail_(m) {
  const html = (m.parts || []).map(partHtml_).join('');
  const after = (m.after || []).map(partHtml_).join('');
  const plain = []
    .concat((m.parts || []).map(partPlain_))
    .concat(m.button ? [m.button.label + ': ' + m.button.url] : [])
    .concat((m.after || []).map(partPlain_))
    .concat(m.foot ? ['--', m.foot] : [])
    .join('\n\n');
  MailApp.sendEmail({
    to: m.to,
    subject: m.subject,
    name: CONFIG.SITE_NAME,
    body: plain,
    htmlBody: layout_(m.heading || m.subject, html, m.button, after, m.foot),
  });
}

function layout_(heading, bodyHtml, button, afterHtml, foot) {
  const btn = button
    ? '<p style="margin:26px 0"><a href="' + esc_(button.url) + '" style="background:#0F5B4A;color:#ffffff;text-decoration:none;padding:13px 24px;border-radius:10px;font-weight:bold;display:inline-block">' + esc_(button.label) + '</a></p>'
    : '';
  const footHtml = foot
    ? '<p style="font-size:12px;line-height:1.55;color:#5B6764;border-top:1px solid #E1E7E5;padding-top:16px;margin:26px 0 0">' + esc_(foot) + '</p>'
    : '';
  return '<div style="background:#F4F7F6;padding:32px 14px;font-family:Arial,Helvetica,sans-serif;color:#0F1715">' +
    '<div style="max-width:560px;margin:0 auto;background:#ffffff;border:1px solid #E1E7E5;border-radius:14px;padding:30px">' +
    '<p style="margin:0 0 22px;font-size:18px;font-weight:bold;color:#0F5B4A">' + esc_(CONFIG.SITE_NAME) + '</p>' +
    '<h1 style="font-weight:bold;font-size:24px;line-height:1.25;margin:0 0 18px">' + esc_(heading) + '</h1>' +
    '<div style="font-size:15px;line-height:1.65">' + bodyHtml + '</div>' + btn +
    '<div style="font-size:14px;line-height:1.65;color:#26302D">' + (afterHtml || '') + '</div>' + footHtml +
    '</div></div>';
}

function partHtml_(x) { return x.html != null ? x.html : '<p style="margin:0 0 14px" dir="auto">' + nl_(x.text) + '</p>'; }
function partPlain_(x) { return x.plain != null ? x.plain : x.text; }
function quote_(text) {
  return {
    html: '<div dir="auto" style="border-left:3px solid #C47D12;background:#F4F7F6;padding:14px 18px;margin:4px 0 18px;font-size:15px;line-height:1.7">' + nl_(text) + '</div>',
    plain: '----------\n' + text + '\n----------',
  };
}

/* ================= Sheet storage ================= */
// Values that could look like formulas or numbers are prefixed (hashes) or stored as JSON (user text).
function table_(name) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(name);
  if (!sh) {
    sh = ss.insertSheet(name);
    sh.appendRow(TABLES[name]);
    sh.setFrozenRows(1);
  }
  return sh;
}

function readAll_(name) {
  const cols = TABLES[name];
  const values = table_(name).getDataRange().getValues();
  const out = [];
  for (let i = 1; i < values.length; i++) {
    const o = { _row: i + 1 };
    cols.forEach((c, j) => { o[c] = values[i][j]; });
    if (!o[cols[0]]) continue;
    out.push(decode_(name, o));
  }
  return out;
}

function decode_(name, o) {
  const num = k => { o[k] = Number(o[k]) || 0; };
  const str = k => { o[k] = String(o[k] == null ? '' : o[k]); };
  if (name === 'Users') {
    ['id', 'email', 'status', 'timeZone', 'passHash', 'salt', 'codeHash', 'codePurpose'].forEach(str);
    ['createdAt', 'codeExpires', 'codeAttempts'].forEach(num);
    o.data = parse_(o.data, {});
    o.data.name = String(o.data.name || '');
    o.data.log = Array.isArray(o.data.log) ? o.data.log : [];
  } else if (name === 'Sessions') {
    ['tokenHash', 'userId'].forEach(str);
    ['createdAt', 'expiresAt'].forEach(num);
  } else if (name === 'Wills') {
    ['id', 'userId', 'status'].forEach(str);
    ['createdAt', 'updatedAt', 'lastCheckIn', 'deadline', 'deliveredAt'].forEach(num);
    o.remindersSent = parse_(o.remindersSent, []);
    o.linkHashes = parse_(o.linkHashes, []);
    o.data = parse_(o.data, {});
    o.data.recipients = Array.isArray(o.data.recipients) ? o.data.recipients : [];
    o.data.message = String(o.data.message || '');
    o.data.ownerName = String(o.data.ownerName || '');
    o.data.ownerEmail = String(o.data.ownerEmail || '');
  }
  return o;
}

function write_(name, o) {
  const cols = TABLES[name];
  const line = cols.map(c => {
    const v = o[c];
    if (v == null) return '';
    if (typeof v === 'object') return JSON.stringify(v);
    return v;
  });
  if (name === 'Wills' && line[cols.indexOf('data')].length > 49000) {
    throw new UserError('Your will is too long to save. Please shorten the message or the notes.');
  }
  const sh = table_(name);
  if (o._row) {
    sh.getRange(o._row, 1, 1, cols.length).setValues([line]);
  } else {
    sh.appendRow(line);
    o._row = sh.getLastRow();
  }
}

function userByEmail_(email) {
  if (!email) return null;
  return readAll_('Users').find(u => u.email === email && u.status !== 'deleted') || null;
}

function willOf_(userId) {
  return readAll_('Wills')
    .filter(w => w.userId === userId && (w.status === 'active' || w.status === 'delivered'))
    .sort((a, b) => b.createdAt - a.createdAt)[0] || null;
}

/* ================= Sessions & auth ================= */
function newSession_(u) {
  const token = randomId_() + randomId_() + randomId_();
  write_('Sessions', {
    tokenHash: sha_(token),
    userId: u.id,
    createdAt: Date.now(),
    expiresAt: Date.now() + CONFIG.SESSION_DAYS * DAY_MS,
  });
  return token;
}

function auth_(b) {
  const token = String((b && b.token) || '');
  if (!token) throw new UserError(AUTH_ERROR, 'auth');
  const h = sha_(token);
  const s = readAll_('Sessions').find(x => x.tokenHash === h);
  if (!s || s.expiresAt < Date.now()) throw new UserError(AUTH_ERROR, 'auth');
  const u = readAll_('Users').find(x => x.id === s.userId);
  if (!u || u.status !== 'active') throw new UserError(AUTH_ERROR, 'auth');
  return { user: u, session: s };
}

function killSessions_(userId, exceptHash) {
  readAll_('Sessions').forEach(s => {
    if (s.userId === userId && s.tokenHash !== exceptHash && s.expiresAt) {
      s.expiresAt = 0;
      write_('Sessions', s);
    }
  });
}

function state_(u, token) {
  const w = willOf_(u.id);
  const out = {
    ok: true,
    user: { name: u.data.name, email: u.email, timeZone: u.timeZone || 'UTC', createdAt: u.createdAt, hasPassword: !!u.passHash, google: !!u.data.google },
    will: w ? publicWill_(w) : null,
    activity: u.data.log.slice(-8).reverse(),
    serverTime: Date.now(),
  };
  if (token) out.token = token;
  return out;
}

function publicWill_(w) {
  return {
    status: w.status,
    message: w.data.message,
    recipients: w.data.recipients.map(p => ({ name: p.name, email: p.email, relation: p.relation || '', note: p.note || '', sentAt: p.sentAt || 0 })),
    createdAt: w.createdAt,
    updatedAt: w.updatedAt,
    lastCheckIn: w.lastCheckIn,
    deadline: w.deadline,
    deliveredAt: w.deliveredAt,
    remindersSent: w.remindersSent,
    checkInDays: CONFIG.CHECK_IN_DAYS,
    reminderDays: CONFIG.REMINDER_DAYS,
  };
}

/* ================= Passwords & codes ================= */
function pepper_() {
  const props = PropertiesService.getScriptProperties();
  let p = props.getProperty('PEPPER');
  if (!p) {
    p = randomId_() + randomId_() + randomId_() + randomId_();
    props.setProperty('PEPPER', p); // never change this, or every password stops working
  }
  return p;
}

function hashPassword_(password, salt) {
  if (!salt) return '';
  const pepper = pepper_();
  let h = salt + ':' + password;
  for (let i = 0; i < CONFIG.HASH_ROUNDS; i++) {
    h = Utilities.base64EncodeWebSafe(Utilities.computeHmacSha256Signature(h, pepper));
  }
  return 'h' + h;
}

function setPassword_(u, password) {
  u.salt = 's' + randomId_();
  u.passHash = hashPassword_(password, u.salt);
}

function codeHash_(userId, purpose, code) {
  return 'h' + Utilities.base64EncodeWebSafe(Utilities.computeHmacSha256Signature(userId + ':' + purpose + ':' + code, pepper_()));
}

function checkCode_(u, purpose, code) {
  code = String(code || '').replace(/\D/g, '');
  if (!u.codeHash || u.codePurpose !== purpose || Date.now() > u.codeExpires) {
    throw new UserError('This code has expired. Send yourself a new one.');
  }
  if (u.codeAttempts >= CONFIG.CODE_ATTEMPTS) throw new UserError('Too many wrong codes. Send yourself a new one.');
  if (!same_(codeHash_(u.id, purpose, code), u.codeHash)) {
    u.codeAttempts += 1;
    write_('Users', u);
    throw new UserError("That code isn't right. Use the code from our latest email.");
  }
  clearCode_(u);
}

function clearCode_(u) { u.codeHash = ''; u.codePurpose = ''; u.codeExpires = 0; u.codeAttempts = 0; }

function sixDigits_() {
  const n = parseInt(Utilities.getUuid().replace(/-/g, '').slice(0, 12), 16) % 1000000;
  return ('000000' + n).slice(-6);
}

/* ================= Helpers ================= */
function cleanWill_(b, u) {
  const message = text_(b.message, CONFIG.MAX_MESSAGE);
  if (!message) throw new UserError('Write your will before saving.');
  const list = Array.isArray(b.recipients) ? b.recipients : [];
  if (!list.length) throw new UserError('Add at least one person to receive your will.');
  if (list.length > CONFIG.MAX_RECIPIENTS) throw new UserError('You can add up to ' + CONFIG.MAX_RECIPIENTS + ' people.');
  const seen = {};
  const recipients = list.map((p, i) => {
    p = p || {};
    const name = text_(p.name, 80);
    if (!name) throw new UserError('Person ' + (i + 1) + ' needs a name.');
    const e = String(p.email || '').trim().toLowerCase();
    if (e.length > 120 || !EMAIL_RE.test(e)) throw new UserError('Add a valid email address for ' + name + '.');
    if (e === u.email) throw new UserError(name + " can't use your own email address.");
    if (seen[e]) throw new UserError(e + ' is listed twice.');
    seen[e] = true;
    return { name: name, email: e, relation: text_(p.relation, 60), note: text_(p.note, CONFIG.MAX_NOTE), sentAt: 0 };
  });
  return { message: message, recipients: recipients };
}

function checkIn_(w) {
  const now = Date.now();
  w.lastCheckIn = now;
  w.deadline = now + CONFIG.CHECK_IN_DAYS * DAY_MS;
  w.remindersSent = [];
}

function wipeWill_(w, status) {
  w.status = status;
  w.linkHashes = [];
  w.data = { ownerName: '', ownerEmail: '', message: '', recipients: [] };
}

function log_(u, text) {
  u.data.log.push({ at: Date.now(), text: text });
  if (u.data.log.length > 30) u.data.log = u.data.log.slice(-30);
}

function checkQuota_() {
  if (MailApp.getRemainingDailyQuota() <= CONFIG.RESERVED_QUOTA) {
    throw new UserError("We've reached today's email limit. Please try again tomorrow.");
  }
}

function ownerTz_(w) {
  const u = readAll_('Users').find(x => x.id === w.userId);
  return (u && u.timeZone) || 'UTC';
}

function text_(v, max) { return String(v == null ? '' : v).replace(/\r\n?/g, '\n').trim().slice(0, max); }

function email_(v) {
  const e = String(v || '').trim().toLowerCase();
  if (e.length > 120 || !EMAIL_RE.test(e)) throw new UserError('Enter a valid email address.');
  return e;
}

function password_(v) {
  const p = String(v || '');
  if (p.length < CONFIG.MIN_PASSWORD) throw new UserError('Use at least ' + CONFIG.MIN_PASSWORD + ' characters for your password.');
  if (p.length > 200) throw new UserError('That password is too long.');
  return p;
}

function cleanTz_(tz) {
  tz = String(tz || '');
  if (!/^[A-Za-z0-9_+\-\/]{1,64}$/.test(tz)) return 'UTC';
  try { Utilities.formatDate(new Date(), tz, 'yyyy'); return tz; } catch (e) { return 'UTC'; }
}

function fmt_(ms, tz) {
  if (!ms) return 'an unknown date';
  return Utilities.formatDate(new Date(ms), tz || 'UTC', 'd MMM yyyy, h:mm a') + ' (' + (tz || 'UTC') + ')';
}

function people_(n) { return n === 1 ? '1 person' : n + ' people'; }

function names_(list) {
  const n = list.map(p => p.name);
  if (n.length <= 1) return n[0] || 'the people you chose';
  if (n.length <= 3) return n.slice(0, -1).join(', ') + ' and ' + n[n.length - 1];
  return n.slice(0, 2).join(', ') + ' and ' + (n.length - 2) + ' others';
}

function randomId_() { return Utilities.getUuid().replace(/-/g, ''); }

function sha_(s) {
  const bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, String(s), Utilities.Charset.UTF_8);
  return 'h' + bytes.map(b => ('0' + (b & 0xff).toString(16)).slice(-2)).join('');
}

function key_(email) { return Utilities.base64EncodeWebSafe(email); }

// Comparison that takes the same time whether the strings differ early or late
function same_(a, b) {
  a = String(a || ''); b = String(b || '');
  if (!a || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function parse_(v, fallback) { try { return v ? JSON.parse(String(v)) : fallback; } catch (e) { return fallback; } }
function esc_(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]); }
function nl_(s) { return esc_(s).replace(/\n/g, '<br>'); }
function json_(obj) { return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON); }

function locked_(fn, body) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) throw new UserError('The server is busy. Please try again in a moment.');
  try { return fn(body); } finally { lock.releaseLock(); }
}

/* ================= Testing: skip time without waiting 90 days ================= */
function testSkipDays() {
  const u = userByEmail_(TEST_EMAIL.toLowerCase());
  if (!u) throw new Error('No account found for ' + TEST_EMAIL);
  const w = willOf_(u.id);
  if (!w || w.status !== 'active') throw new Error('No active will for ' + TEST_EMAIL);
  w.deadline -= TEST_SKIP_DAYS * DAY_MS;
  write_('Wills', w);
  Logger.log('Deadline moved to ' + fmt_(w.deadline, u.timeZone) + '. Now run hourlyCheck.');
}
