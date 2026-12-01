'use strict';
/** First-run data: the 4 books that were hard-coded in the website + an admin account. */
const SEED_BOOKS = [
  { title: 'เงาในแสงเทียน', author: 'พิมพ์พิมล', cover: 'linear-gradient(160deg,#6fb4ea,#233a6b)', publisher: 'สถาพรบุ๊คส์', category: 'นวนิยาย / นิยายรัก', price: 400, copies: 5 },
  { title: 'ดาบกุหลาบ', author: 'มณีพิภุษา', cover: 'linear-gradient(160deg,#c43d4f,#3a1a3f)', publisher: 'แพรวสำนักพิมพ์', category: 'นวนิยาย / แฟนตาซี', price: 350, copies: 5 },
  { title: 'ซ่อนเสียงในหมอก', author: 'ภูมินทร์', cover: 'linear-gradient(160deg,#8a7a55,#1f2a22)', publisher: 'สนพ.ดอกหญ้า', category: 'ลึกลับ / สืบสวน', price: 320, copies: 5 },
  { title: 'Sky Doctor', author: 'ทีมกู้ภัยฟ้าใส', cover: 'linear-gradient(160deg,#4aa8e0,#e8553d)', publisher: 'นานมีบุ๊คส์', category: 'แพทย์ / ผจญภัย', price: 380, copies: 5 },
];

function seed(db, { log = console.log, production = process.env.NODE_ENV === 'production' } = {}) {
  if (db.books.count() === 0) {
    SEED_BOOKS.forEach((b) => db.books.create(b));
    log(`[seed] inserted ${SEED_BOOKS.length} books`);
  }
  if (!db.users.list().some((u) => u.role === 'admin')) {
    const password = process.env.ADMIN_PASSWORD || (production ? null : 'admin1234');
    if (!password) {
      log('[seed] no admin created: set ADMIN_PASSWORD (required when NODE_ENV=production)');
      return;
    }
    const username = process.env.ADMIN_USERNAME || 'admin';
    db.users.create({ username, email: process.env.ADMIN_EMAIL || 'admin@library.local', password, role: 'admin' });
    log(`[seed] admin account "${username}" created` + (process.env.ADMIN_PASSWORD ? '' : ' with the DEFAULT dev password "admin1234" - change it!'));
  }
}

module.exports = { seed, SEED_BOOKS };
