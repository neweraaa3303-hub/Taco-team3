'use strict';
/** Loads the real public/index.html (with library-client.js) in jsdom against a live server and clicks through it. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM, VirtualConsole, requestInterceptor } = require('jsdom');
const { createApp } = require('../server/app');

let server, db, origin;
test.before(async () => {
  const x = createApp({ dbFile: ':memory:', silent: true, authRateLimit: { max: 100000 } });
  db = x.db;
  server = await new Promise((res) => { const s = x.app.listen(0, () => res(s)); });
  origin = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => { server.close(); db.close(); });

// External resources (Google Fonts) get an empty stylesheet so tests never touch the network.
const localOnly = requestInterceptor((request) => {
  if (!request.url.startsWith('http://127.0.0.1')) return new Response('', { headers: { 'Content-Type': 'text/css' } });
});

async function openSite({ token, apiBase, hash = '' } = {}) {
  const dom = await JSDOM.fromURL(`${origin}/${hash}`, {
    runScripts: 'dangerously', resources: { interceptors: [localOnly] }, pretendToBeVisual: true, virtualConsole: new VirtualConsole(),
    beforeParse(w) {
      w.fetch = (u, o = {}) => { const { signal, ...rest } = o; return fetch(new URL(u, w.location.href), rest); };
      if (token) w.localStorage.setItem('library.token', token);
      if (apiBase) w.LIBRARY_CONFIG = { apiBase };
    },
  });
  return dom.window;
}
const until = async (fn, msg) => {
  for (let i = 0; i < 100; i++) { try { if (fn()) return; } catch (e) {} await new Promise((r) => setTimeout(r, 20)); }
  throw new Error('timeout: ' + msg);
};
const click = (w, sel) => w.document.querySelector(sel).dispatchEvent(new w.MouseEvent('click', { bubbles: true, cancelable: true }));
// The site's own hashchange listener is registered first, so by the time ours runs the view is rendered.
const go = (w, hash) => new Promise((res) => {
  if (w.location.hash === '#' + hash) return res();
  w.addEventListener('hashchange', () => res(), { once: true });
  w.location.hash = hash;
});
const type = (w, sel, v) => { w.document.querySelector(sel).value = v; };

test('site loads books from the database and keeps its layout', async () => {
  db.books.update(1, { title: 'เงาในแสงเทียน (DB)' });
  const w = await openSite();
  await until(() => w.LibraryClient.isOnline() && w.BOOKS[0].t.includes('(DB)'), 'books from db');
  await go(w, 'home');
  assert.equal(w.document.querySelectorAll('.book').length, 4);
  assert.ok(w.document.querySelector('.cover b').textContent.includes('(DB)'));
  db.books.update(1, { title: 'เงาในแสงเทียน' });
});

test('register, reserve, renew, favourite, pay, feedback, logout - and state persists in the database', async () => {
  const w = await openSite();
  await until(() => w.LibraryClient.isOnline(), 'online');
  await go(w, 'register');
  type(w, '#u', 'tester'); type(w, '#e', 'tester@mail.com'); type(w, '#p', 'secret12');
  click(w, '#reg');
  await until(() => w.S.user === 'tester' && w.location.hash === '#home', 'registered');
  assert.ok(db.users.authenticate('tester', 'secret12'));
  const uid = db.users.authenticate('tester', 'secret12').id;

  click(w, '[data-res="2"]');
  await until(() => w.S.reserved[2], 'reserved');
  assert.equal(db.reservations.list({ user_id: uid }).length, 1);
  await until(() => w.document.querySelector('[data-res="2"]').disabled, 'button disabled after re-render');

  await go(w, 'renew');
  click(w, '#ok');
  await until(() => w.document.querySelector('.msg'), 'renew message');
  assert.match(w.document.querySelector('.msg').textContent, /14 วัน/);
  assert.equal(db.reservations.list({ user_id: uid })[0].renew_count, 1);

  await go(w, 'home');
  click(w, '[data-fav="3"]');
  await until(() => w.S.fav[3], 'fav');
  assert.deepEqual(db.favorites.ids(uid), [3]);

  await go(w, 'fine');
  click(w, '#pay');
  await until(() => w.S.paid, 'paid');
  assert.equal(db.fines.list({ user_id: uid })[0].status, 'paid');

  await go(w, 'feedback');
  type(w, '#fb', 'ขอบคุณค่ะ'); click(w, '#send');
  await until(() => w.S.sent, 'feedback sent');
  assert.equal(db.feedback.list({ user_id: uid })[0].message, 'ขอบคุณค่ะ');

  // a fresh page load with the saved token restores everything
  const token = w.localStorage.getItem('library.token');
  const w2 = await openSite({ token, hash: '#home' });
  await until(() => w2.S.user === 'tester' && w2.S.reserved[2] && w2.S.fav[3] && w2.S.paid, 'state restored');
  assert.match(w2.document.querySelector('#nav').textContent, /ออกจากระบบ \(tester\)/);

  // logout clears the session on both sides
  click(w2, '#out');
  await until(() => w2.S.user === null && !w2.localStorage.getItem('library.token'), 'logged out');
  assert.equal((await fetch(`${origin}/api/auth/me`, { headers: { Authorization: `Bearer ${token}` } })).status, 401);
});

test('login errors are shown inside the existing .err box; duplicate reserve and guest reserve are handled', async () => {
  const w = await openSite();
  await until(() => w.LibraryClient.isOnline(), 'online');
  await go(w, 'login');
  type(w, '#u', 'tester'); type(w, '#p', 'wrong-pass'); click(w, '#login');
  await until(() => w.document.querySelector('#le').textContent.length > 0, 'error text');
  assert.match(w.document.querySelector('#le').textContent, /ไม่ถูกต้อง/);
  await go(w, 'home');
  click(w, '[data-res="1"]'); // guest
  await until(() => w.location.hash === '#login' && w.document.querySelector('#u'), 'guest redirected to login');
  type(w, '#u', 'tester'); type(w, '#p', 'secret12'); click(w, '#login');
  await until(() => w.S.user === 'tester', 'logged in');
  assert.ok(w.S.reserved[2]);
});

test('HTML in book data is escaped (no script injection through the database)', async () => {
  const w0 = await openSite();
  await until(() => w0.LibraryClient.isOnline(), 'online');
  const b = db.books.create({ title: '<img src=x onerror=alert(1)>', author: 'a"b', copies: 1 });
  const w = await openSite();
  await until(() => w.BOOKS.some((x) => x.id === b.id), 'new book');
  await go(w, 'home');
  assert.equal(w.document.querySelector('.grid img'), null);
  assert.ok([...w.document.querySelectorAll('.cover b')].some((e) => e.textContent === '<img src=x onerror=alert(1)>'));
  db.books.remove(b.id);
});

test('offline fallback: if the API is unreachable the original site behaviour is untouched', async () => {
  const w = await openSite({ apiBase: 'http://127.0.0.1:9' });
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(w.LibraryClient.isOnline(), false);
  await go(w, 'login');
  type(w, '#u', 'offline-user'); type(w, '#p', 'x'); click(w, '#login');
  await until(() => w.S.user === 'offline-user' && w.location.hash === '#home', 'original fake login');
  await until(() => w.document.querySelector('[data-res="1"]'), 'home rendered');
  click(w, '[data-res="1"]');
  await until(() => w.S.reserved[1], 'original local reserve');
  assert.equal(w.BOOKS.length, 4);
});
