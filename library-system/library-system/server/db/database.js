'use strict';
/**
 * Database module for the Digital Library (SQLite via better-sqlite3).
 *
 * Fully independent of Express and of the website. Usage:
 *   const { open } = require('./database');
 *   const db = open('data/library.db');       // or open(':memory:')
 *   db.books.list();  db.reservations.create({ user_id: 1, book_id: 2 });
 *
 * Every repository method is synchronous, returns plain objects and throws
 * DbError (code: NOT_FOUND | CONFLICT | INVALID) for expected failures.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');

const DAY = 86400000;
const now = () => new Date().toISOString();
const addDays = (n) => new Date(Date.now() + n * DAY).toISOString();

class DbError extends Error {
  constructor(code, message, reason) {
    super(message);
    this.name = 'DbError';
    this.code = code;
    this.reason = reason;
  }
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  username      TEXT NOT NULL UNIQUE COLLATE NOCASE,
  email         TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,
  role          TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('member','admin')),
  created_at    TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS books (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  title      TEXT NOT NULL,
  author     TEXT NOT NULL,
  cover      TEXT NOT NULL DEFAULT 'linear-gradient(160deg,#6fb4ea,#233a6b)',
  publisher  TEXT NOT NULL DEFAULT '',
  category   TEXT NOT NULL DEFAULT '',
  price      REAL NOT NULL DEFAULT 0 CHECK (price >= 0),
  copies     INTEGER NOT NULL DEFAULT 1 CHECK (copies >= 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS reservations (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id         INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  book_id         INTEGER NOT NULL REFERENCES books(id) ON DELETE RESTRICT,
  status          TEXT NOT NULL DEFAULT 'reserved'
                  CHECK (status IN ('reserved','picked_up','returned','cancelled')),
  reserved_at     TEXT NOT NULL,
  pickup_deadline TEXT,
  due_date        TEXT,
  renew_count     INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_reservation_active
  ON reservations(user_id, book_id) WHERE status IN ('reserved','picked_up');
CREATE TABLE IF NOT EXISTS favorites (
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  book_id    INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  PRIMARY KEY (user_id, book_id)
);
CREATE TABLE IF NOT EXISTS fines (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  book_id    INTEGER NOT NULL REFERENCES books(id) ON DELETE RESTRICT,
  amount     REAL NOT NULL CHECK (amount >= 0),
  status     TEXT NOT NULL DEFAULT 'unpaid' CHECK (status IN ('unpaid','paid')),
  created_at TEXT NOT NULL,
  paid_at    TEXT
);
CREATE TABLE IF NOT EXISTS feedback (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER REFERENCES users(id) ON DELETE SET NULL,
  message    TEXT NOT NULL,
  status     TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new','read','resolved')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_res_user ON reservations(user_id);
CREATE INDEX IF NOT EXISTS ix_res_book ON reservations(book_id);
CREATE INDEX IF NOT EXISTS ix_fines_user ON fines(user_id);
`;

// ---- password hashing (built-in scrypt, no native deps) ----
function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  return `scrypt$${salt.toString('hex')}$${crypto.scryptSync(pw, salt, 64).toString('hex')}`;
}
function checkPassword(pw, stored) {
  const [alg, salt, hash] = String(stored).split('$');
  if (alg !== 'scrypt' || !salt || !hash) return false;
  const expected = Buffer.from(hash, 'hex');
  return crypto.timingSafeEqual(expected, crypto.scryptSync(pw, Buffer.from(salt, 'hex'), expected.length));
}
const DUMMY_HASH = hashPassword('dummy-password'); // equalises timing for unknown users
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

// ---- translate SQLite constraint errors into DbError ----
function translate(e) {
  if (e instanceof DbError) return e;
  const c = (e && e.code) || '';
  if (c === 'SQLITE_CONSTRAINT_UNIQUE' || c === 'SQLITE_CONSTRAINT_PRIMARYKEY')
    return new DbError('CONFLICT', 'ข้อมูลซ้ำกับที่มีอยู่แล้ว', 'DUPLICATE');
  // ON DELETE RESTRICT violations are reported as SQLITE_CONSTRAINT_TRIGGER with the same message
  if (c === 'SQLITE_CONSTRAINT_FOREIGNKEY' || /FOREIGN KEY constraint failed/.test(e.message || ''))
    return new DbError('CONFLICT', 'ไม่สามารถดำเนินการได้ เพราะข้อมูลถูกอ้างอิงอยู่ หรืออ้างอิงข้อมูลที่ไม่มีอยู่', 'FOREIGN_KEY');
  if (c.startsWith('SQLITE_CONSTRAINT')) return new DbError('INVALID', 'ข้อมูลไม่ถูกต้อง', 'CONSTRAINT');
  return e;
}
function guarded(repo) {
  for (const k of Object.keys(repo)) {
    const fn = repo[k];
    repo[k] = (...a) => { try { return fn(...a); } catch (e) { throw translate(e); } };
  }
  return repo;
}

function build(db) {
  const tx = (fn) => db.transaction(fn);
  const must = (row, what) => { if (!row) throw new DbError('NOT_FOUND', `ไม่พบ${what}`); return row; };
  const patchRow = (table, id, patch, allowed) => {
    const keys = allowed.filter((k) => patch[k] !== undefined);
    if (!keys.length) return;
    const row = { id };
    keys.forEach((k) => { row[k] = patch[k]; });
    db.prepare(`UPDATE ${table} SET ${keys.map((k) => `${k}=@${k}`).join(',')} WHERE id=@id`).run(row);
  };
  const where = (conds) => (conds.length ? ` WHERE ${conds.join(' AND ')}` : '');

  // ---------------- users ----------------
  const pub = (u) => u && { id: u.id, username: u.username, email: u.email, role: u.role, created_at: u.created_at };
  const getUser = (id) => pub(db.prepare('SELECT * FROM users WHERE id=?').get(id));
  const users = {
    list: () => db.prepare('SELECT * FROM users ORDER BY id').all().map(pub),
    get: getUser,
    create({ username, email, password, role = 'member' }) {
      if (db.prepare('SELECT 1 FROM users WHERE username=?').get(username))
        throw new DbError('CONFLICT', 'ชื่อผู้ใช้นี้ถูกใช้แล้ว', 'USERNAME_TAKEN');
      if (db.prepare('SELECT 1 FROM users WHERE email=?').get(email))
        throw new DbError('CONFLICT', 'อีเมลนี้ถูกใช้แล้ว', 'EMAIL_TAKEN');
      const r = db.prepare('INSERT INTO users(username,email,password_hash,role,created_at) VALUES(?,?,?,?,?)')
        .run(username, email, hashPassword(password), role, now());
      return getUser(r.lastInsertRowid);
    },
    update(id, patch) {
      must(getUser(id), 'ผู้ใช้');
      if (patch.username !== undefined && db.prepare('SELECT 1 FROM users WHERE username=? AND id<>?').get(patch.username, id))
        throw new DbError('CONFLICT', 'ชื่อผู้ใช้นี้ถูกใช้แล้ว', 'USERNAME_TAKEN');
      if (patch.email !== undefined && db.prepare('SELECT 1 FROM users WHERE email=? AND id<>?').get(patch.email, id))
        throw new DbError('CONFLICT', 'อีเมลนี้ถูกใช้แล้ว', 'EMAIL_TAKEN');
      const p = { ...patch };
      if (p.password !== undefined) p.password_hash = hashPassword(p.password);
      patchRow('users', id, p, ['username', 'email', 'role', 'password_hash']);
      if (p.password !== undefined) db.prepare('DELETE FROM sessions WHERE user_id=?').run(id);
      return getUser(id);
    },
    remove: (id) => db.prepare('DELETE FROM users WHERE id=?').run(id).changes > 0,
    /** Returns the public user, or null when login/password do not match. */
    authenticate(login, password) {
      const u = db.prepare('SELECT * FROM users WHERE username=@l OR email=@l').get({ l: login });
      const ok = checkPassword(password, u ? u.password_hash : DUMMY_HASH);
      return u && ok ? pub(u) : null;
    },
  };

  // ---------------- sessions (opaque bearer tokens, stored hashed) ----------------
  const sessions = {
    create(userId, ttlMs = 7 * DAY) {
      const token = crypto.randomBytes(32).toString('base64url');
      const t = Date.now();
      db.prepare('INSERT INTO sessions(token_hash,user_id,created_at,expires_at) VALUES(?,?,?,?)')
        .run(sha256(token), userId, new Date(t).toISOString(), new Date(t + ttlMs).toISOString());
      return token;
    },
    resolve(token) {
      const s = db.prepare('SELECT * FROM sessions WHERE token_hash=?').get(sha256(token));
      if (!s) return null;
      if (s.expires_at < now()) { db.prepare('DELETE FROM sessions WHERE token_hash=?').run(s.token_hash); return null; }
      return getUser(s.user_id);
    },
    revoke: (token) => db.prepare('DELETE FROM sessions WHERE token_hash=?').run(sha256(token)).changes > 0,
    purgeExpired: () => db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(now()).changes,
  };

  // ---------------- books ----------------
  const BOOK_SQL = `SELECT b.*, (SELECT COUNT(*) FROM reservations r WHERE r.book_id=b.id
    AND r.status IN ('reserved','picked_up')) AS reserved_count FROM books b`;
  const withAvail = (b) => b && { ...b, available: Math.max(0, b.copies - b.reserved_count) };
  const getBook = (id) => withAvail(db.prepare(`${BOOK_SQL} WHERE b.id=?`).get(id));
  const BOOK_FIELDS = ['title', 'author', 'cover', 'publisher', 'category', 'price', 'copies'];
  const books = {
    count: () => db.prepare('SELECT COUNT(*) n FROM books').get().n,
    list({ q } = {}) {
      if (!q) return db.prepare(`${BOOK_SQL} ORDER BY b.id`).all().map(withAvail);
      const like = `%${String(q).replace(/[\\%_]/g, '\\$&')}%`;
      return db.prepare(`${BOOK_SQL} WHERE b.title LIKE @l ESCAPE '\\' OR b.author LIKE @l ESCAPE '\\'
        OR b.publisher LIKE @l ESCAPE '\\' OR b.category LIKE @l ESCAPE '\\' ORDER BY b.id`).all({ l: like }).map(withAvail);
    },
    get: getBook,
    create(b) {
      const t = now();
      const r = db.prepare(`INSERT INTO books(title,author,cover,publisher,category,price,copies,created_at,updated_at)
        VALUES(@title,@author,@cover,@publisher,@category,@price,@copies,@t,@t)`).run({
        title: b.title, author: b.author,
        cover: b.cover ?? 'linear-gradient(160deg,#6fb4ea,#233a6b)',
        publisher: b.publisher ?? '', category: b.category ?? '', price: b.price ?? 0, copies: b.copies ?? 1, t,
      });
      return getBook(r.lastInsertRowid);
    },
    update(id, patch) {
      must(getBook(id), 'หนังสือ');
      patchRow('books', id, { ...patch, updated_at: now() }, [...BOOK_FIELDS, 'updated_at']);
      return getBook(id);
    },
    remove: (id) => db.prepare('DELETE FROM books WHERE id=?').run(id).changes > 0,
  };

  // ---------------- reservations ----------------
  const RES_SQL = `SELECT r.*, u.username, b.title, b.author, b.cover FROM reservations r
    JOIN users u ON u.id=r.user_id JOIN books b ON b.id=r.book_id`;
  const getRes = (id) => db.prepare(`${RES_SQL} WHERE r.id=?`).get(id);
  const reservations = {
    list({ user_id, book_id, status } = {}) {
      const c = [], p = {};
      if (user_id) { c.push('r.user_id=@user_id'); p.user_id = user_id; }
      if (book_id) { c.push('r.book_id=@book_id'); p.book_id = book_id; }
      if (status) { c.push('r.status=@status'); p.status = status; }
      return db.prepare(`${RES_SQL}${where(c)} ORDER BY r.id DESC`).all(p);
    },
    get: getRes,
    create: tx(({ user_id, book_id }) => {
      const book = must(getBook(book_id), 'หนังสือ');
      must(getUser(user_id), 'ผู้ใช้');
      if (db.prepare("SELECT 1 FROM reservations WHERE user_id=? AND book_id=? AND status IN ('reserved','picked_up')").get(user_id, book_id))
        throw new DbError('CONFLICT', 'คุณจองหนังสือเล่มนี้ไว้แล้ว', 'ALREADY_RESERVED');
      if (book.available <= 0)
        throw new DbError('CONFLICT', 'หนังสือเล่มนี้ถูกจองครบทุกเล่มแล้ว', 'OUT_OF_STOCK');
      const r = db.prepare('INSERT INTO reservations(user_id,book_id,status,reserved_at,pickup_deadline) VALUES(?,?,?,?,?)')
        .run(user_id, book_id, 'reserved', now(), addDays(3)); // site text: pick up within 3 days
      return getRes(r.lastInsertRowid);
    }),
    update(id, patch) {
      must(getRes(id), 'การจอง');
      patchRow('reservations', id, patch, ['status', 'due_date', 'pickup_deadline']);
      return getRes(id);
    },
    /** Extends the loan: new due date = 14 days from now (matches the site's renew message). */
    renew(id) {
      const r = must(getRes(id), 'การจอง');
      if (!['reserved', 'picked_up'].includes(r.status))
        throw new DbError('CONFLICT', 'การจองนี้ไม่สามารถต่ออายุได้', 'NOT_RENEWABLE');
      db.prepare('UPDATE reservations SET due_date=?, renew_count=renew_count+1 WHERE id=?').run(addDays(14), id);
      return getRes(id);
    },
    remove: (id) => db.prepare('DELETE FROM reservations WHERE id=?').run(id).changes > 0,
  };

  // ---------------- favorites ----------------
  const favorites = {
    ids: (user_id) => db.prepare('SELECT book_id FROM favorites WHERE user_id=? ORDER BY created_at').all(user_id).map((r) => r.book_id),
    list: (user_id) => db.prepare(`SELECT b.* FROM favorites f JOIN books b ON b.id=f.book_id
      WHERE f.user_id=? ORDER BY f.created_at`).all(user_id),
    add(user_id, book_id) {
      must(getBook(book_id), 'หนังสือ');
      db.prepare('INSERT OR IGNORE INTO favorites(user_id,book_id,created_at) VALUES(?,?,?)').run(user_id, book_id, now());
      return true;
    },
    remove: (user_id, book_id) => db.prepare('DELETE FROM favorites WHERE user_id=? AND book_id=?').run(user_id, book_id).changes > 0,
  };

  // ---------------- fines ----------------
  const FINE_SQL = `SELECT f.*, u.username, b.title FROM fines f JOIN users u ON u.id=f.user_id JOIN books b ON b.id=f.book_id`;
  const getFine = (id) => db.prepare(`${FINE_SQL} WHERE f.id=?`).get(id);
  const insertFine = (user_id, book_id, amount, status, paid_at) =>
    db.prepare('INSERT INTO fines(user_id,book_id,amount,status,created_at,paid_at) VALUES(?,?,?,?,?,?)')
      .run(user_id, book_id, amount, status, now(), paid_at).lastInsertRowid;
  const payFine = (id) => {
    must(getFine(id), 'ค่าปรับ');
    db.prepare("UPDATE fines SET status='paid', paid_at=COALESCE(paid_at, ?) WHERE id=?").run(now(), id);
    return getFine(id);
  };
  const fines = {
    list({ user_id, status } = {}) {
      const c = [], p = {};
      if (user_id) { c.push('f.user_id=@user_id'); p.user_id = user_id; }
      if (status) { c.push('f.status=@status'); p.status = status; }
      return db.prepare(`${FINE_SQL}${where(c)} ORDER BY f.id DESC`).all(p);
    },
    get: getFine,
    create: ({ user_id, book_id, amount }) => getFine(insertFine(user_id, book_id, amount, 'unpaid', null)),
    update(id, patch) {
      must(getFine(id), 'ค่าปรับ');
      const p = { ...patch };
      if (p.status === 'paid') p.paid_at = now();
      else if (p.status === 'unpaid') p.paid_at = null;
      patchRow('fines', id, p, ['amount', 'status', 'paid_at']);
      return getFine(id);
    },
    remove: (id) => db.prepare('DELETE FROM fines WHERE id=?').run(id).changes > 0,
    pay: payFine,
    /**
     * Used by the website's fine page, which always shows one book and its price.
     * Pays the user's unpaid fine for that book; if none exists, records a settled
     * fine for the book price. Idempotent once paid.
     */
    payForBook: tx((user_id, book_id) => {
      const book = must(getBook(book_id), 'หนังสือ');
      const unpaid = db.prepare("SELECT id FROM fines WHERE user_id=? AND book_id=? AND status='unpaid' ORDER BY id LIMIT 1").get(user_id, book_id);
      if (unpaid) return payFine(unpaid.id);
      const paid = db.prepare("SELECT id FROM fines WHERE user_id=? AND book_id=? AND status='paid' ORDER BY id DESC LIMIT 1").get(user_id, book_id);
      if (paid) return getFine(paid.id);
      return getFine(insertFine(user_id, book_id, book.price, 'paid', now()));
    }),
  };

  // ---------------- feedback ----------------
  const FB_SQL = `SELECT f.*, u.username FROM feedback f LEFT JOIN users u ON u.id=f.user_id`;
  const getFb = (id) => db.prepare(`${FB_SQL} WHERE f.id=?`).get(id);
  const feedback = {
    list({ user_id, status } = {}) {
      const c = [], p = {};
      if (user_id) { c.push('f.user_id=@user_id'); p.user_id = user_id; }
      if (status) { c.push('f.status=@status'); p.status = status; }
      return db.prepare(`${FB_SQL}${where(c)} ORDER BY f.id DESC`).all(p);
    },
    get: getFb,
    create({ user_id = null, message }) {
      const t = now();
      const r = db.prepare('INSERT INTO feedback(user_id,message,status,created_at,updated_at) VALUES(?,?,?,?,?)')
        .run(user_id, message, 'new', t, t);
      return getFb(r.lastInsertRowid);
    },
    update(id, patch) {
      must(getFb(id), 'ความคิดเห็น');
      patchRow('feedback', id, { ...patch, updated_at: now() }, ['message', 'status', 'updated_at']);
      return getFb(id);
    },
    remove: (id) => db.prepare('DELETE FROM feedback WHERE id=?').run(id).changes > 0,
  };

  return {
    users: guarded(users), sessions: guarded(sessions), books: guarded(books),
    reservations: guarded(reservations), favorites: guarded(favorites),
    fines: guarded(fines), feedback: guarded(feedback),
    raw: db, close: () => db.close(),
  };
}

function open(file = ':memory:') {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.exec(SCHEMA);
  return build(db);
}

module.exports = { open, DbError };
