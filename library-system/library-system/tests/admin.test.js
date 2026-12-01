'use strict';
/** Drives public/admin.html in jsdom: login, list, create, edit, delete a book through the real UI. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM, VirtualConsole, requestInterceptor } = require('jsdom');
const { createApp } = require('../server/app');

test('admin page: login -> list -> create -> edit -> delete book', async () => {
  const x = createApp({ dbFile: ':memory:', silent: true });
  const server = await new Promise((res) => { const s = x.app.listen(0, () => res(s)); });
  try {
    const dom = await JSDOM.fromURL(`http://127.0.0.1:${server.address().port}/admin`, {
      runScripts: 'dangerously', resources: { interceptors: [requestInterceptor(() => undefined)] }, pretendToBeVisual: true, virtualConsole: new VirtualConsole(),
      beforeParse(w) {
        w.fetch = (u, o = {}) => fetch(new URL(u, w.location.href), o);
        w.HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', ''); };
        w.HTMLDialogElement.prototype.close = function () { this.removeAttribute('open'); };
        w.confirm = () => true;
      },
    });
    const w = dom.window, $ = (s) => w.document.querySelector(s);
    const until = async (fn, m) => { for (let i = 0; i < 100; i++) { try { if (fn()) return; } catch (e) {} await new Promise((r) => setTimeout(r, 20)); } throw new Error('timeout: ' + m); };
    const btn = (t) => [...w.document.querySelectorAll('button')].find((b) => b.textContent === t);

    await until(() => $('.login'), 'login view');
    const [u, p] = w.document.querySelectorAll('.login input');
    u.value = 'admin'; p.value = 'admin1234'; btn('เข้าสู่ระบบ').click();
    await until(() => $('table') && w.document.querySelectorAll('tbody tr').length === 4, 'books table');

    btn('+ เพิ่ม').click();
    const inputs = w.document.querySelectorAll('dialog input');
    inputs[0].value = 'หนังสือจากแอดมิน'; inputs[1].value = 'ผู้แต่งทดสอบ'; inputs[4].value = '120'; inputs[5].value = '3';
    btn('บันทึก').click();
    await until(() => w.document.querySelectorAll('tbody tr').length === 5, 'row added');
    assert.equal(x.db.books.list().pop().title, 'หนังสือจากแอดมิน');

    [...w.document.querySelectorAll('tbody tr')].pop().querySelectorAll('button')[0].click();
    const ed = w.document.querySelectorAll('dialog input'); ed[4].value = '199';
    btn('บันทึก').click();
    await until(() => x.db.books.list().pop().price === 199, 'edited');

    [...w.document.querySelectorAll('tbody tr')].pop().querySelectorAll('button')[1].click();
    await until(() => w.document.querySelectorAll('tbody tr').length === 4, 'row deleted');
    assert.equal(x.db.books.count(), 4);
  } finally { server.close(); x.db.close(); }
});
