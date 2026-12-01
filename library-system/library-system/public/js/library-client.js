/*!
 * library-client.js - connects the existing website to the database API.
 *
 * Loaded AFTER the site's own inline script. It never edits the site's code; it:
 *   1. replaces the contents of the global BOOKS array with books from the database,
 *   2. restores the logged-in user's reservations / favourites / fines into the global S,
 *   3. intercepts (capture phase) the buttons that need persistence and calls the API instead.
 *
 * If the API cannot be reached, it does nothing and the site works exactly as before.
 * Optional config (define BEFORE this script):  window.LIBRARY_CONFIG = { apiBase: 'http://localhost:3000' };
 */
(function () {
  'use strict';
  if (typeof BOOKS === 'undefined' || typeof S === 'undefined' || typeof V === 'undefined' || typeof render !== 'function') return;

  var cfg = window.LIBRARY_CONFIG || {};
  var API = (cfg.apiBase != null ? cfg.apiBase : (location.protocol === 'file:' ? 'http://localhost:3000' : '')) + '/api';
  var KEY = 'library.token';
  var st = { online: false, token: null, reservations: [] };
  try { st.token = localStorage.getItem(KEY); } catch (e) {}

  function q(s) { return document.querySelector(s); }
  function esc(v) { return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) { return '&#' + c.charCodeAt(0) + ';'; }); }
  function saveToken(t) {
    st.token = t;
    try { t ? localStorage.setItem(KEY, t) : localStorage.removeItem(KEY); } catch (e) {}
  }
  function fmtDate(iso) {
    try { return new Date(iso).toLocaleDateString('th-TH', { day: 'numeric', month: 'long', year: 'numeric' }); } catch (e) { return iso; }
  }

  // ---- small toast (own element, outside #app so re-renders do not remove it) ----
  var toastEl;
  function toast(msg) {
    if (!toastEl) {
      toastEl = document.createElement('div');
      toastEl.setAttribute('role', 'status');
      toastEl.style.cssText = 'position:fixed;left:50%;bottom:calc(20px + env(safe-area-inset-bottom,0px));transform:translateX(-50%);max-width:90vw;background:#2f4a8f;color:#fff;padding:12px 20px;border-radius:14px;font:500 15px Prompt,Sarabun,sans-serif;box-shadow:0 8px 24px rgba(0,0,0,.35);z-index:50;display:none;text-align:center';
      document.body.appendChild(toastEl);
    }
    toastEl.textContent = msg;
    toastEl.style.display = 'block';
    clearTimeout(toastEl._t);
    toastEl._t = setTimeout(function () { toastEl.style.display = 'none'; }, 3500);
  }

  // ---- API call: resolves with parsed JSON, rejects with Error{status,reason,network} ----
  function call(method, path, body) {
    var opt = { method: method, headers: {} };
    if (body !== undefined) { opt.headers['Content-Type'] = 'application/json'; opt.body = JSON.stringify(body); }
    if (st.token) opt.headers.Authorization = 'Bearer ' + st.token;
    var ctl = typeof AbortController === 'function' ? new AbortController() : null;
    var timer = ctl && setTimeout(function () { ctl.abort(); }, 8000);
    if (ctl) opt.signal = ctl.signal;
    return fetch(API + path, opt).then(function (r) {
      clearTimeout(timer);
      return r.json().catch(function () { return null; }).then(function (d) {
        st.online = true;
        if (r.ok) return d;
        var err = new Error((d && d.error && d.error.message) || 'เกิดข้อผิดพลาด กรุณาลองใหม่');
        err.status = r.status; err.reason = d && d.error && d.error.reason;
        throw err;
      });
    }, function () {
      clearTimeout(timer);
      var err = new Error('เชื่อมต่อเซิร์ฟเวอร์ไม่ได้ กรุณาลองใหม่อีกครั้ง');
      err.network = true;
      throw err;
    });
  }

  // ---- mapping database rows -> the site's own data shapes ----
  // The site writes these strings into innerHTML, so they are HTML-escaped here.
  function mapBook(b) {
    return { id: b.id, t: esc(b.title), a: esc(b.author), c: esc(b.cover), pub: esc(b.publisher), cat: esc(b.category), price: b.price, available: b.available };
  }
  function isActive(r) { return r.status === 'reserved' || r.status === 'picked_up'; }
  function hydrate(state) {
    S.user = esc(state.user.username);
    S.reserved = {}; S.fav = {};
    st.reservations = state.reservations || [];
    st.reservations.forEach(function (r) { if (isActive(r)) S.reserved[r.book_id] = 1; });
    (state.favorites || []).forEach(function (id) { S.fav[id] = true; });
    S.paid = (state.fines || []).some(function (f) { return BOOKS[0] && f.book_id === BOOKS[0].id && f.status === 'paid'; });
  }
  function clearSession() {
    saveToken(null);
    S.user = null; S.reserved = {}; S.fav = {}; S.paid = false; S.renewed = null; S.sent = false;
    st.reservations = [];
  }
  function fail(e) {
    if (e.status === 401 && st.token) {
      clearSession();
      toast('เซสชันหมดอายุ กรุณาเข้าสู่ระบบใหม่');
      if (location.hash === '#login') render(); else location.hash = 'login';
      return;
    }
    toast(e.message);
  }
  function needLogin(msg) { toast(msg); if (location.hash === '#login') render(); else location.hash = 'login'; }
  function goHome() { if (location.hash === '#home') render(); else location.hash = 'home'; }
  function errBox() {
    var e = q('#le');
    if (!e) {
      e = document.createElement('div');
      e.className = 'err'; e.id = 'le'; e.setAttribute('role', 'alert');
      var btn = q('#reg') || q('#login');
      btn.parentNode.insertBefore(e, btn);
    }
    return e;
  }
  function afterAuth(res) {
    saveToken(res.token);
    return call('GET', '/me/state').then(function (state) { hydrate(state); goHome(); });
  }

  // ---- click handlers ----
  var handlers = {
    login: function () {
      var u = (q('#u').value || '').trim(), p = q('#p').value, err = errBox();
      if (!u) { q('#u').focus(); return; }
      if (S.lm === 'e' && !/^\S+@\S+\.\S+$/.test(u)) { err.textContent = 'กรอกอีเมลให้ถูกต้อง เช่น name@mail.com'; q('#u').focus(); return; }
      if (!p) { err.textContent = 'กรุณากรอกรหัสผ่าน'; q('#p').focus(); return; }
      err.textContent = '';
      call('POST', '/auth/login', { login: u, password: p }).then(afterAuth).catch(function (e) { errBox().textContent = e.message; });
    },
    reg: function () {
      var u = (q('#u').value || '').trim(), em = (q('#e').value || '').trim(), p = q('#p').value, err = errBox();
      if (u.length < 3) { err.textContent = 'ชื่อผู้ใช้ต้องมีอย่างน้อย 3 ตัวอักษร'; q('#u').focus(); return; }
      if (!/^\S+@\S+\.\S+$/.test(em)) { err.textContent = 'กรอกอีเมลให้ถูกต้อง เช่น name@mail.com'; q('#e').focus(); return; }
      if (p.length < 6) { err.textContent = 'รหัสผ่านต้องมีอย่างน้อย 6 ตัวอักษร'; q('#p').focus(); return; }
      err.textContent = '';
      call('POST', '/auth/register', { username: u, email: em, password: p }).then(afterAuth).catch(function (e) { errBox().textContent = e.message; });
    },
    res: function (t) {
      if (!st.token) return needLogin('กรุณาเข้าสู่ระบบก่อนจองหนังสือ');
      var id = t.dataset.res;
      call('POST', '/reservations', { book_id: Number(id) }).then(function (r) {
        st.reservations.push(r); S.reserved[id] = 1; render();
        toast('จองสำเร็จ รับหนังสือที่ห้องสมุดภายใน ' + fmtDate(r.pickup_deadline));
      }).catch(function (e) {
        if (e.reason === 'ALREADY_RESERVED') { S.reserved[id] = 1; render(); }
        fail(e);
      });
    },
    fav: function (t) {
      var id = t.dataset.fav, on = !S.fav[id];
      call(on ? 'PUT' : 'DELETE', '/favorites/' + id).then(function () { S.fav[id] = on; render(); }).catch(fail);
    },
    ok: function () {
      if (!st.token) return needLogin('กรุณาเข้าสู่ระบบก่อนต่ออายุหนังสือ');
      var c = q('input[name=rn]:checked'); if (!c) return;
      var bid = Number(c.value);
      var r = st.reservations.filter(function (x) { return x.book_id === bid && isActive(x); })[0];
      if (!r) return toast('ยังไม่ได้จองหนังสือเล่มนี้ จึงต่ออายุไม่ได้');
      call('POST', '/reservations/' + r.id + '/renew').then(function (u) {
        st.reservations = st.reservations.map(function (x) { return x.id === u.id ? u : x; });
        var b = BOOKS.filter(function (x) { return x.id === bid; })[0];
        S.renewed = b ? b.t : '';
        render();
      }).catch(fail);
    },
    pay: function () {
      if (!st.token) return needLogin('กรุณาเข้าสู่ระบบก่อนชำระค่าปรับ');
      call('POST', '/fines/pay', { book_id: BOOKS[0].id }).then(function () { S.paid = true; render(); }).catch(fail);
    },
    send: function () {
      var el = q('#fb'), msg = el && el.value.trim();
      call('POST', '/feedback', { message: msg }).then(function () { S.sent = true; render(); }).catch(fail);
    },
  };

  // Capture phase on document runs before the site's own (bubble-phase) click handler.
  document.addEventListener('click', function (e) {
    if (!st.online) return; // API unreachable: leave the site's original behaviour untouched
    var t = e.target.closest('[data-res],[data-fav],#login,#reg,#ok,#pay,#send,#out');
    if (!t) return;
    if (t.id === 'out') { // logout: clean up, then let the site's own handler finish the job
      if (st.token) call('POST', '/auth/logout').catch(function () {});
      clearSession();
      return;
    }
    var key = t.dataset.res !== undefined ? 'res' : t.dataset.fav !== undefined ? 'fav' : t.id;
    if (key === 'fav' && !st.token) return;                              // guests keep local-only hearts
    if (key === 'send' && !(q('#fb') && q('#fb').value.trim())) return;  // empty: site focuses the field
    e.stopPropagation(); e.preventDefault();
    handlers[key](t);
  }, true);

  // ---- startup ----
  function init() {
    call('GET', '/books').then(function (list) {
      if (list.length) { BOOKS.length = 0; list.forEach(function (b) { BOOKS.push(mapBook(b)); }); }
      if (!st.token) return;
      return call('GET', '/me/state').then(hydrate);
    }).catch(function (e) {
      if (e.status === 401) saveToken(null);
    }).then(function () {
      var a = document.activeElement;
      if (st.online && !(a && /^(INPUT|TEXTAREA)$/.test(a.tagName))) render();
    });
  }
  window.LibraryClient = { call: call, refresh: init, isOnline: function () { return st.online; } };
  init();
})();
