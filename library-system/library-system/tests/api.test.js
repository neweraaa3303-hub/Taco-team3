'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../server/app');

let server, base, db;
test.before(async () => {
  ({ db, app: server } = (() => { const x = createApp({ dbFile: ':memory:', silent: true, authRateLimit: { max: 100000 } }); return { db: x.db, app: x.app }; })());
  server = await new Promise((res) => { const s = server.listen(0, () => res(s)); });
  base = `http://127.0.0.1:${server.address().port}/api`;
});
test.after(() => { server.close(); db.close(); });

async function req(method, path, body, token) {
  const r = await fetch(base + path, {
    method,
    headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  return { status: r.status, body: text ? JSON.parse(text) : null };
}
const register = async (n) => (await req('POST', '/auth/register', { username: n, email: `${n}@mail.com`, password: 'secret12' })).body;
const adminToken = async () => (await req('POST', '/auth/login', { login: 'admin', password: 'admin1234' })).body.token;

test('auth: register, login by username and email, me, logout, bad credentials', async () => {
  const reg = await req('POST', '/auth/register', { username: 'alice', email: 'alice@mail.com', password: 'secret12' });
  assert.equal(reg.status, 201);
  assert.equal(reg.body.user.role, 'member');
  assert.equal((await req('POST', '/auth/register', { username: 'ALICE', email: 'x@mail.com', password: 'secret12' })).status, 409);
  assert.equal((await req('POST', '/auth/register', { username: 'bob', email: 'bad', password: 'secret12' })).status, 400);
  assert.equal((await req('POST', '/auth/register', { username: 'bob', email: 'b@mail.com', password: '123' })).status, 400);
  const byName = await req('POST', '/auth/login', { login: 'alice', password: 'secret12' });
  const byMail = await req('POST', '/auth/login', { login: 'ALICE@mail.com', password: 'secret12' });
  assert.equal(byName.status, 200); assert.equal(byMail.status, 200);
  assert.equal((await req('POST', '/auth/login', { login: 'alice', password: 'wrong' })).status, 401);
  assert.equal((await req('GET', '/auth/me', null, byName.body.token)).body.user.username, 'alice');
  await req('POST', '/auth/logout', {}, byName.body.token);
  assert.equal((await req('GET', '/auth/me', null, byName.body.token)).status, 401);
  assert.equal(db.raw.prepare('SELECT password_hash h FROM users WHERE username=?').get('alice').h.startsWith('scrypt$'), true);
});

test('books: public read, admin-only CRUD, validation', async () => {
  const list = await req('GET', '/books');
  assert.equal(list.body.length, 4);
  assert.equal((await req('GET', '/books?q=Sky')).body.length, 1);
  const member = (await register('carol')).token, admin = await adminToken();
  const nb = { title: 'หนังสือทดสอบ', author: 'ผู้เขียน', price: 199, copies: 2 };
  assert.equal((await req('POST', '/books', nb)).status, 401);
  assert.equal((await req('POST', '/books', nb, member)).status, 403);
  const created = await req('POST', '/books', nb, admin);
  assert.equal(created.status, 201); assert.equal(created.body.available, 2);
  const id = created.body.id;
  assert.equal((await req('POST', '/books', { ...nb, cover: 'red;background:url(x)' }, admin)).status, 400);
  assert.equal((await req('POST', '/books', { author: 'x' }, admin)).status, 400);
  const upd = await req('PUT', `/books/${id}`, { price: 250, publisher: 'สนพ.ทดสอบ' }, admin);
  assert.equal(upd.body.price, 250); assert.equal(upd.body.title, 'หนังสือทดสอบ');
  assert.equal((await req('GET', `/books/${id}`)).body.publisher, 'สนพ.ทดสอบ');
  assert.equal((await req('DELETE', `/books/${id}`, null, admin)).status, 204);
  assert.equal((await req('GET', `/books/${id}`)).status, 404);
  assert.equal((await req('GET', '/books/abc')).status, 400);
});

test('reservations: create, duplicate, stock, renew, ownership, delete', async () => {
  const a = await register('dave'), b = await register('erin'), admin = await adminToken();
  const r1 = await req('POST', '/reservations', { book_id: 2 }, a.token);
  assert.equal(r1.status, 201); assert.equal(r1.body.status, 'reserved'); assert.ok(r1.body.pickup_deadline);
  const dup = await req('POST', '/reservations', { book_id: 2 }, a.token);
  assert.equal(dup.status, 409); assert.equal(dup.body.error.reason, 'ALREADY_RESERVED');
  assert.equal((await req('POST', '/reservations', { book_id: 999 }, a.token)).status, 404);
  assert.equal((await req('POST', '/reservations', { book_id: 2 })).status, 401);
  // members only see their own
  assert.equal((await req('GET', '/reservations', null, b.token)).body.length, 0);
  assert.equal((await req('GET', `/reservations/${r1.body.id}`, null, b.token)).status, 404);
  assert.equal((await req('POST', `/reservations/${r1.body.id}/renew`, {}, b.token)).status, 404);
  const renewed = await req('POST', `/reservations/${r1.body.id}/renew`, {}, a.token);
  assert.equal(renewed.body.renew_count, 1);
  const days = (Date.parse(renewed.body.due_date) - Date.now()) / 86400000;
  assert.ok(days > 13.9 && days <= 14);
  // stock: book with 1 copy
  const one = (await req('POST', '/books', { title: 'One', author: 'A', copies: 1 }, admin)).body;
  assert.equal((await req('POST', '/reservations', { book_id: one.id }, a.token)).status, 201);
  const oos = await req('POST', '/reservations', { book_id: one.id }, b.token);
  assert.equal(oos.status, 409); assert.equal(oos.body.error.reason, 'OUT_OF_STOCK');
  // book with reservations cannot be deleted
  assert.equal((await req('DELETE', `/books/${one.id}`, null, admin)).status, 409);
  // admin update + list all + filter
  assert.equal((await req('PUT', `/reservations/${r1.body.id}`, { status: 'returned' }, admin)).body.status, 'returned');
  assert.equal((await req('PUT', `/reservations/${r1.body.id}`, { status: 'nope' }, admin)).status, 400);
  assert.equal((await req('POST', `/reservations/${r1.body.id}/renew`, {}, a.token)).status, 409);
  assert.ok((await req('GET', '/reservations?status=returned', null, admin)).body.length >= 1);
  // owner can cancel (delete) own
  assert.equal((await req('DELETE', `/reservations/${r1.body.id}`, null, b.token)).status, 404);
  assert.equal((await req('DELETE', `/reservations/${r1.body.id}`, null, a.token)).status, 204);
});

test('favorites: add, idempotent, list, remove', async () => {
  const u = await register('frank');
  await req('PUT', '/favorites/1', {}, u.token); await req('PUT', '/favorites/1', {}, u.token); await req('PUT', '/favorites/3', {}, u.token);
  assert.deepEqual((await req('GET', '/me/state', null, u.token)).body.favorites, [1, 3]);
  assert.equal((await req('GET', '/favorites', null, u.token)).body.length, 2);
  await req('DELETE', '/favorites/1', null, u.token);
  assert.deepEqual((await req('GET', '/me/state', null, u.token)).body.favorites, [3]);
  assert.equal((await req('PUT', '/favorites/999', {}, u.token)).status, 404);
});

test('fines: pay for book (idempotent), admin CRUD, ownership', async () => {
  const u = await register('gina'), other = await register('hank'), admin = await adminToken();
  const p1 = await req('POST', '/fines/pay', { book_id: 1 }, u.token);
  assert.equal(p1.body.status, 'paid'); assert.equal(p1.body.amount, 400);
  const p2 = await req('POST', '/fines/pay', { book_id: 1 }, u.token);
  assert.equal(p2.body.id, p1.body.id);
  assert.equal((await req('GET', '/me/state', null, u.token)).body.fines.length, 1);
  const uid = (await req('GET', '/auth/me', null, u.token)).body.user.id;
  const f = await req('POST', '/fines', { user_id: uid, book_id: 2, amount: 50 }, admin);
  assert.equal(f.status, 201); assert.equal(f.body.status, 'unpaid');
  assert.equal((await req('POST', `/fines/${f.body.id}/pay`, {}, other.token)).status, 404);
  assert.equal((await req('POST', `/fines/${f.body.id}/pay`, {}, u.token)).body.status, 'paid');
  assert.equal((await req('PUT', `/fines/${f.body.id}`, { status: 'unpaid', amount: 75 }, admin)).body.paid_at, null);
  assert.equal((await req('POST', '/fines', { user_id: uid, book_id: 2, amount: 1 }, u.token)).status, 403);
  assert.equal((await req('DELETE', `/fines/${f.body.id}`, null, admin)).status, 204);
});

test('feedback: guest create, own list, edit, admin status, delete', async () => {
  const u = await register('ivy'), other = await register('jack'), admin = await adminToken();
  assert.equal((await req('POST', '/feedback', { message: '   ' })).status, 400);
  const guest = await req('POST', '/feedback', { message: 'from a guest' });
  assert.equal(guest.status, 201); assert.equal(guest.body.user_id, null);
  const mine = await req('POST', '/feedback', { message: 'ห้องสมุดดีมาก' }, u.token);
  assert.equal((await req('GET', '/feedback', null, u.token)).body.length, 1);
  assert.ok((await req('GET', '/feedback', null, admin)).body.length >= 2);
  assert.equal((await req('PUT', `/feedback/${mine.body.id}`, { message: 'แก้ไข' }, u.token)).body.message, 'แก้ไข');
  assert.equal((await req('PUT', `/feedback/${mine.body.id}`, { message: 'x' }, other.token)).status, 404);
  assert.equal((await req('PUT', `/feedback/${mine.body.id}`, { status: 'resolved' }, admin)).body.status, 'resolved');
  // a member cannot change the status: the field is ignored, the stored status stays 'resolved' (set by admin)
  await req('PUT', `/feedback/${mine.body.id}`, { status: 'new' }, u.token);
  assert.equal((await req('GET', '/feedback', null, u.token)).body[0].status, 'resolved');
  assert.equal((await req('DELETE', `/feedback/${mine.body.id}`, null, u.token)).status, 204);
});

test('users: admin-only CRUD, no self-delete/demote, password change revokes sessions', async () => {
  const m = await register('kate'), admin = await adminToken();
  assert.equal((await req('GET', '/users', null, m.token)).status, 403);
  const all = await req('GET', '/users', null, admin);
  assert.ok(all.body.every((x) => !('password_hash' in x)));
  const created = await req('POST', '/users', { username: 'leo', email: 'leo@mail.com', password: 'secret12', role: 'admin' }, admin);
  assert.equal(created.body.role, 'admin');
  assert.equal((await req('PUT', `/users/${created.body.id}`, { email: 'leo2@mail.com' }, admin)).body.email, 'leo2@mail.com');
  const leoTok = (await req('POST', '/auth/login', { login: 'leo', password: 'secret12' })).body.token;
  await req('PUT', `/users/${created.body.id}`, { password: 'newsecret1' }, admin);
  assert.equal((await req('GET', '/auth/me', null, leoTok)).status, 401);
  assert.equal((await req('POST', '/auth/login', { login: 'leo', password: 'newsecret1' })).status, 200);
  const me = (await req('GET', '/auth/me', null, admin)).body.user;
  assert.equal((await req('DELETE', `/users/${me.id}`, null, admin)).status, 400);
  assert.equal((await req('PUT', `/users/${me.id}`, { role: 'member' }, admin)).status, 400);
  assert.equal((await req('DELETE', `/users/${created.body.id}`, null, admin)).status, 204);
  assert.equal((await req('GET', `/users/${created.body.id}`, null, admin)).status, 404);
});

test('misc: unknown route -> JSON 404, malformed JSON -> 400', async () => {
  assert.equal((await req('GET', '/nope')).status, 404);
  const r = await fetch(base + '/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{bad' });
  assert.equal(r.status, 400);
});
