'use strict';
/** REST API (Express router) on top of the database module. All routes live under /api. */
const express = require('express');
const { DbError } = require('./db/database');

class HttpError extends Error {
  constructor(status, message, code, reason) {
    super(message);
    this.status = status; this.code = code || 'ERROR'; this.reason = reason;
  }
}
const bad = (m) => new HttpError(400, m, 'INVALID');
const notFound = (what) => new HttpError(404, `ไม่พบ${what}`, 'NOT_FOUND');

// ---------- validation helpers ----------
const USER_RE = /^[\p{L}\p{M}\p{N}_.\-]+$/u;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const COVER_RE = /^[#(),.%\-\sA-Za-z0-9]+$/; // CSS colours/gradients only (no quotes, ';', ':', url())
const RES_STATUS = ['reserved', 'picked_up', 'returned', 'cancelled'];

function str(b, key, { label = key, required = false, min = 0, max = 200, pattern, patternMsg, allowEmpty = false } = {}) {
  let v = b[key];
  if (v === undefined || v === null) { if (required) throw bad(`กรุณากรอก${label}`); return undefined; }
  if (typeof v !== 'string') throw bad(`${label}ไม่ถูกต้อง`);
  v = v.trim();
  if (!v) { if (required) throw bad(`กรุณากรอก${label}`); return allowEmpty ? '' : undefined; }
  if (v.length < min || v.length > max) throw bad(`${label}ต้องมีความยาว ${min}-${max} ตัวอักษร`);
  if (pattern && !pattern.test(v)) throw bad(patternMsg || `${label}ไม่ถูกต้อง`);
  return v;
}
function num(b, key, { label = key, required = false, min = 0, max = 1e9, integer = false } = {}) {
  let v = b[key];
  if (v === undefined || v === null || v === '') { if (required) throw bad(`กรุณากรอก${label}`); return undefined; }
  if (typeof v === 'string') v = Number(v);
  if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max || (integer && !Number.isInteger(v))) throw bad(`${label}ไม่ถูกต้อง`);
  return v;
}
function oneOf(b, key, list, { label = key, required = false } = {}) {
  const v = b[key];
  if (v === undefined || v === null || v === '') { if (required) throw bad(`กรุณาเลือก${label}`); return undefined; }
  if (!list.includes(v)) throw bad(`${label}ไม่ถูกต้อง`);
  return v;
}
function password(b, required) {
  const v = b.password;
  if (v === undefined || v === null || v === '') { if (required) throw bad('กรุณากรอกรหัสผ่าน'); return undefined; }
  if (typeof v !== 'string' || v.length < 6 || v.length > 100) throw bad('รหัสผ่านต้องมีความยาว 6-100 ตัวอักษร');
  return v;
}
const dateStr = (b, key, label) => {
  const v = str(b, key, { label, max: 40 });
  if (v !== undefined && Number.isNaN(Date.parse(v))) throw bad(`${label}ไม่ถูกต้อง`);
  return v === undefined ? v : new Date(v).toISOString();
};
const compact = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
const parseId = (v) => { const n = Number(v); if (!Number.isInteger(n) || n < 1) throw bad('รหัสไม่ถูกต้อง'); return n; };
const body = (req) => (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {});

// ---------- middleware ----------
const authenticate = (db) => (req, res, next) => {
  const m = /^Bearer\s+(\S+)$/i.exec(req.get('authorization') || '');
  req.token = m ? m[1] : null;
  req.user = m ? db.sessions.resolve(m[1]) : null;
  next();
};
const requireAuth = (req, res, next) =>
  req.user ? next() : next(new HttpError(401, 'กรุณาเข้าสู่ระบบ', 'UNAUTHENTICATED'));
const requireAdmin = (req, res, next) => {
  if (!req.user) return next(new HttpError(401, 'กรุณาเข้าสู่ระบบ', 'UNAUTHENTICATED'));
  return req.user.role === 'admin' ? next() : next(new HttpError(403, 'ต้องเป็นผู้ดูแลระบบเท่านั้น', 'FORBIDDEN'));
};
function rateLimit({ windowMs = 60000, max = 20 } = {}) {
  const hits = new Map();
  return (req, res, next) => {
    const t = Date.now(), e = hits.get(req.ip);
    if (!e || t - e.start > windowMs) {
      if (hits.size > 5000) hits.clear();
      hits.set(req.ip, { start: t, n: 1 });
      return next();
    }
    return ++e.n > max ? next(new HttpError(429, 'ส่งคำขอบ่อยเกินไป กรุณาลองใหม่ภายหลัง', 'RATE_LIMITED')) : next();
  };
}

function createApi(db, opts = {}) {
  const r = express.Router();
  const authLimit = rateLimit(opts.authRateLimit);
  const ttl = opts.sessionTtlMs || 7 * 86400000;
  const w = (fn) => (req, res, next) => { try { fn(req, res); } catch (e) { next(e); } };
  const isAdmin = (req) => req.user && req.user.role === 'admin';
  /** Members only see their own rows; others get 404 (do not leak existence). */
  const owned = (req, row, what) => { if (!row || (!isAdmin(req) && row.user_id !== req.user.id)) throw notFound(what); return row; };
  const del = (fn, what) => w((req, res) => { if (!fn(parseId(req.params.id), req)) throw notFound(what); res.status(204).end(); });

  r.use(authenticate(db));
  r.get('/health', w((req, res) => res.json({ status: 'ok' })));

  // ----- auth -----
  r.post('/auth/register', authLimit, w((req, res) => {
    const b = body(req);
    const user = db.users.create({
      username: str(b, 'username', { label: 'ชื่อผู้ใช้', required: true, min: 3, max: 30, pattern: USER_RE, patternMsg: 'ชื่อผู้ใช้ใช้ได้เฉพาะตัวอักษร ตัวเลข _ . -' }),
      email: str(b, 'email', { label: 'อีเมล', required: true, max: 120, pattern: EMAIL_RE, patternMsg: 'กรอกอีเมลให้ถูกต้อง เช่น name@mail.com' }),
      password: password(b, true),
      role: 'member', // self-registration can never create an admin
    });
    res.status(201).json({ token: db.sessions.create(user.id, ttl), user });
  }));
  r.post('/auth/login', authLimit, w((req, res) => {
    const b = body(req);
    const login = str(b, 'login', { label: 'ชื่อผู้ใช้หรืออีเมล', required: true, max: 120 });
    const user = db.users.authenticate(login, typeof b.password === 'string' ? b.password : '');
    if (!user) throw new HttpError(401, 'ชื่อผู้ใช้/อีเมลหรือรหัสผ่านไม่ถูกต้อง', 'BAD_CREDENTIALS');
    res.json({ token: db.sessions.create(user.id, ttl), user });
  }));
  r.post('/auth/logout', w((req, res) => { if (req.token) db.sessions.revoke(req.token); res.json({ ok: true }); }));
  r.get('/auth/me', requireAuth, w((req, res) => res.json({ user: req.user })));
  /** One call the website uses after login to restore reservations / favourites / fines. */
  r.get('/me/state', requireAuth, w((req, res) => res.json({
    user: req.user,
    favorites: db.favorites.ids(req.user.id),
    reservations: db.reservations.list({ user_id: req.user.id }),
    fines: db.fines.list({ user_id: req.user.id }),
  })));

  // ----- users (admin) -----
  r.get('/users', requireAdmin, w((req, res) => res.json(db.users.list())));
  r.get('/users/:id', requireAdmin, w((req, res) => {
    const u = db.users.get(parseId(req.params.id)); if (!u) throw notFound('ผู้ใช้'); res.json(u);
  }));
  r.post('/users', requireAdmin, w((req, res) => {
    const b = body(req);
    res.status(201).json(db.users.create({
      username: str(b, 'username', { label: 'ชื่อผู้ใช้', required: true, min: 3, max: 30, pattern: USER_RE }),
      email: str(b, 'email', { label: 'อีเมล', required: true, max: 120, pattern: EMAIL_RE }),
      password: password(b, true),
      role: oneOf(b, 'role', ['member', 'admin'], { label: 'สิทธิ์' }) || 'member',
    }));
  }));
  r.put('/users/:id', requireAdmin, w((req, res) => {
    const id = parseId(req.params.id), b = body(req);
    const patch = compact({
      username: str(b, 'username', { label: 'ชื่อผู้ใช้', min: 3, max: 30, pattern: USER_RE }),
      email: str(b, 'email', { label: 'อีเมล', max: 120, pattern: EMAIL_RE }),
      password: password(b, false),
      role: oneOf(b, 'role', ['member', 'admin'], { label: 'สิทธิ์' }),
    });
    if (id === req.user.id && patch.role === 'member') throw bad('ไม่สามารถลดสิทธิ์บัญชีของตัวเองได้');
    res.json(db.users.update(id, patch));
  }));
  r.delete('/users/:id', requireAdmin, del((id, req) => {
    if (id === req.user.id) throw bad('ไม่สามารถลบบัญชีของตัวเองได้');
    return db.users.remove(id);
  }, 'ผู้ใช้'));

  // ----- books (public read, admin write) -----
  const bookFields = (b, create) => compact({
    title: str(b, 'title', { label: 'ชื่อหนังสือ', required: create }),
    author: str(b, 'author', { label: 'ผู้แต่ง', required: create }),
    cover: str(b, 'cover', { label: 'สีปก', pattern: COVER_RE, patternMsg: 'สีปกต้องเป็นสี/CSS gradient เช่น linear-gradient(160deg,#6fb4ea,#233a6b)' }),
    publisher: str(b, 'publisher', { label: 'สำนักพิมพ์', allowEmpty: true }),
    category: str(b, 'category', { label: 'หมวดหมู่', allowEmpty: true }),
    price: num(b, 'price', { label: 'ราคา' }),
    copies: num(b, 'copies', { label: 'จำนวนเล่ม', integer: true, max: 100000 }),
  });
  r.get('/books', w((req, res) => res.json(db.books.list({ q: typeof req.query.q === 'string' ? req.query.q.slice(0, 100) : '' }))));
  r.get('/books/:id', w((req, res) => { const x = db.books.get(parseId(req.params.id)); if (!x) throw notFound('หนังสือ'); res.json(x); }));
  r.post('/books', requireAdmin, w((req, res) => res.status(201).json(db.books.create(bookFields(body(req), true)))));
  r.put('/books/:id', requireAdmin, w((req, res) => res.json(db.books.update(parseId(req.params.id), bookFields(body(req), false)))));
  r.delete('/books/:id', requireAdmin, del((id) => db.books.remove(id), 'หนังสือ'));

  // ----- reservations -----
  r.get('/reservations', requireAuth, w((req, res) => {
    const q = req.query;
    const filter = isAdmin(req)
      ? compact({ user_id: q.user_id ? parseId(q.user_id) : undefined, book_id: q.book_id ? parseId(q.book_id) : undefined, status: oneOf(q, 'status', RES_STATUS, { label: 'สถานะ' }) })
      : compact({ user_id: req.user.id, status: oneOf(q, 'status', RES_STATUS, { label: 'สถานะ' }) });
    res.json(db.reservations.list(filter));
  }));
  r.get('/reservations/:id', requireAuth, w((req, res) => res.json(owned(req, db.reservations.get(parseId(req.params.id)), 'การจอง'))));
  r.post('/reservations', requireAuth, w((req, res) => {
    const b = body(req);
    const user_id = isAdmin(req) && b.user_id ? parseId(b.user_id) : req.user.id;
    res.status(201).json(db.reservations.create({ user_id, book_id: parseId(b.book_id) }));
  }));
  r.put('/reservations/:id', requireAdmin, w((req, res) => {
    const b = body(req);
    res.json(db.reservations.update(parseId(req.params.id), compact({
      status: oneOf(b, 'status', RES_STATUS, { label: 'สถานะ' }),
      due_date: dateStr(b, 'due_date', 'วันครบกำหนด'),
      pickup_deadline: dateStr(b, 'pickup_deadline', 'วันรับหนังสือ'),
    })));
  }));
  r.post('/reservations/:id/renew', requireAuth, w((req, res) => {
    const id = parseId(req.params.id);
    owned(req, db.reservations.get(id), 'การจอง');
    res.json(db.reservations.renew(id));
  }));
  r.delete('/reservations/:id', requireAuth, del((id, req) => {
    owned(req, db.reservations.get(id), 'การจอง');
    return db.reservations.remove(id);
  }, 'การจอง'));

  // ----- favourites (own) -----
  r.get('/favorites', requireAuth, w((req, res) => res.json(db.favorites.list(req.user.id))));
  r.put('/favorites/:bookId', requireAuth, w((req, res) => {
    const book_id = parseId(req.params.bookId);
    db.favorites.add(req.user.id, book_id);
    res.json({ book_id, favorite: true });
  }));
  r.delete('/favorites/:bookId', requireAuth, w((req, res) => {
    const book_id = parseId(req.params.bookId);
    db.favorites.remove(req.user.id, book_id);
    res.json({ book_id, favorite: false });
  }));

  // ----- fines -----
  r.get('/fines', requireAuth, w((req, res) => {
    const status = oneOf(req.query, 'status', ['unpaid', 'paid'], { label: 'สถานะ' });
    res.json(db.fines.list(compact({ user_id: isAdmin(req) ? (req.query.user_id ? parseId(req.query.user_id) : undefined) : req.user.id, status })));
  }));
  r.post('/fines', requireAdmin, w((req, res) => {
    const b = body(req);
    res.status(201).json(db.fines.create({
      user_id: parseId(b.user_id), book_id: parseId(b.book_id), amount: num(b, 'amount', { label: 'จำนวนเงิน', required: true }),
    }));
  }));
  r.post('/fines/pay', requireAuth, w((req, res) => res.json(db.fines.payForBook(req.user.id, parseId(body(req).book_id)))));
  r.put('/fines/:id', requireAdmin, w((req, res) => {
    const b = body(req);
    res.json(db.fines.update(parseId(req.params.id), compact({
      amount: num(b, 'amount', { label: 'จำนวนเงิน' }), status: oneOf(b, 'status', ['unpaid', 'paid'], { label: 'สถานะ' }),
    })));
  }));
  r.post('/fines/:id/pay', requireAuth, w((req, res) => {
    const id = parseId(req.params.id);
    owned(req, db.fines.get(id), 'ค่าปรับ');
    res.json(db.fines.pay(id));
  }));
  r.delete('/fines/:id', requireAdmin, del((id) => db.fines.remove(id), 'ค่าปรับ'));

  // ----- feedback (guests may submit) -----
  r.post('/feedback', w((req, res) => {
    const message = str(body(req), 'message', { label: 'ความคิดเห็น', required: true, max: 2000 });
    res.status(201).json(db.feedback.create({ user_id: req.user ? req.user.id : null, message }));
  }));
  r.get('/feedback', requireAuth, w((req, res) => res.json(db.feedback.list(isAdmin(req) ? {} : { user_id: req.user.id }))));
  r.put('/feedback/:id', requireAuth, w((req, res) => {
    const id = parseId(req.params.id), b = body(req);
    const row = owned(req, db.feedback.get(id), 'ความคิดเห็น');
    const patch = compact({ message: str(b, 'message', { label: 'ความคิดเห็น', max: 2000 }) });
    if (isAdmin(req)) Object.assign(patch, compact({ status: oneOf(b, 'status', ['new', 'read', 'resolved'], { label: 'สถานะ' }) }));
    else if (row.user_id !== req.user.id) throw notFound('ความคิดเห็น');
    res.json(db.feedback.update(id, patch));
  }));
  r.delete('/feedback/:id', requireAuth, del((id, req) => {
    owned(req, db.feedback.get(id), 'ความคิดเห็น');
    return db.feedback.remove(id);
  }, 'ความคิดเห็น'));

  return r;
}

const apiNotFound = (req, res, next) => next(notFound('ปลายทาง API'));
function errorHandler(err, req, res, next) { // eslint-disable-line no-unused-vars
  if (res.headersSent) return next(err);
  let status = 500, code = 'SERVER_ERROR', message = 'เกิดข้อผิดพลาดภายในระบบ', reason;
  if (err instanceof HttpError) ({ status, code, message, reason } = err);
  else if (err instanceof DbError) {
    status = err.code === 'NOT_FOUND' ? 404 : err.code === 'CONFLICT' ? 409 : 400;
    ({ code, message, reason } = err);
  } else if (err && (err.type === 'entity.parse.failed' || err.status === 400)) { status = 400; code = 'INVALID'; message = 'รูปแบบข้อมูล JSON ไม่ถูกต้อง'; }
  else if (err && err.type === 'entity.too.large') { status = 413; code = 'TOO_LARGE'; message = 'ข้อมูลใหญ่เกินไป'; }
  else console.error(err);
  res.status(status).json({ error: { code, message, reason } });
}

module.exports = { createApi, apiNotFound, errorHandler, HttpError };
