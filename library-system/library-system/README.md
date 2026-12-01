# ระบบฐานข้อมูลห้องสมุดดิจิทัล (Digital Library Database System)

SQLite database + REST API + a small client bridge that connects your existing website
(`public/index.html`) to the database. The original website code is **not rewritten**.

## Run

```bash
npm install
npm start            # http://localhost:3000   (admin panel: /admin)
npm test             # 14 tests (API + the real website in jsdom + admin page)
```

Requires **Node.js 22 or newer** (the SQLite driver `better-sqlite3` v13 ships prebuilt binaries for Windows/macOS/Linux, so no compiler is needed).
The database file is created automatically at `data/library.db`.
If `npm install` ever tries to compile with `node-gyp`, delete `package-lock.json` (if present) and run `npm install` again.

| Env var | Purpose | Default |
|---|---|---|
| `PORT` | HTTP port | `3000` |
| `DB_PATH` | SQLite file | `data/library.db` |
| `ADMIN_USERNAME` / `ADMIN_EMAIL` / `ADMIN_PASSWORD` | first-run admin account | `admin` / `admin@library.local` / `admin1234` (dev only) |
| `CORS_ORIGIN` | allowed web origin | `*` |
| `NODE_ENV=production` | refuses to create an admin with the default password (set `ADMIN_PASSWORD`) | |

**First thing to do: log in at `/admin` and change the default admin password** (Users tab -> edit).

## Structure

```
server/db/database.js   SQLite schema + all CRUD (independent of Express and the website)
server/db/seed.js       first-run data: the 4 books from the site + admin account
server/api.js           REST routes, validation, auth, error handling
server/app.js, server.js  Express app (serves /api and the static site)
public/index.html       YOUR website: identical except ONE added line  <script src="js/library-client.js">
public/js/library-client.js   the bridge between the website and the API
public/admin.html       separate admin UI: CRUD for books, reservations, fines, feedback, users
tests/                  node:test suites
```

## How the website is connected (no changes to its own code)

`library-client.js` loads after the site's script and:
1. fills the site's `BOOKS` array from `GET /api/books` (so the 4 books now come from the DB);
2. after login, restores the user's reservations, favourites and paid-fine state into the site's `S` object;
3. intercepts the buttons that must be saved: Login, สมัครสมาชิก, จอง, ♥, ยืนยัน (renew), ชำระ, ส่งความคิดเห็น, ออกจากระบบ.

If the API is unreachable, the bridge does nothing and the site behaves exactly as the original (in-memory demo).
To use another API address: `<script>window.LIBRARY_CONFIG={apiBase:'http://host:3000'}</script>` before the bridge script.
Opening `index.html` via `file://` automatically targets `http://localhost:3000`.

## Database tables

`users`, `sessions`, `books`, `reservations`, `favorites`, `fines`, `feedback` (foreign keys on; see `database.js`).
Rules: one active reservation per user per book; stock = `copies` minus active reservations; pickup deadline +3 days;
renew sets due date to +14 days (as the site's text says); a book that has reservations/fines cannot be deleted (409).

## API (all under `/api`, JSON; auth = `Authorization: Bearer <token>`)

| | Public | Member (own data) | Admin |
|---|---|---|---|
| Auth | `POST /auth/register`, `/auth/login` | `POST /auth/logout`, `GET /auth/me`, `GET /me/state` | |
| Books | `GET /books[?q=]`, `GET /books/:id` | | `POST`, `PUT /:id`, `DELETE /:id` |
| Reservations | | `GET`, `POST {book_id}`, `POST /:id/renew`, `DELETE /:id` | all rows, `PUT /:id` (status, dates), create for any user |
| Favourites | | `GET /favorites`, `PUT /favorites/:bookId`, `DELETE /favorites/:bookId` | |
| Fines | | `GET /fines`, `POST /fines/pay {book_id}`, `POST /fines/:id/pay` | `POST`, `PUT /:id`, `DELETE /:id` |
| Feedback | `POST /feedback` (guests allowed) | `GET`, `PUT /:id` (own message), `DELETE /:id` | all rows, set status |
| Users | | | `GET`, `GET /:id`, `POST`, `PUT /:id`, `DELETE /:id` |

Errors: `{ "error": { "code", "message", "reason" } }` with 400/401/403/404/409/429.

## Behaviour notes / limitations

- The website's "ชำระค่าปรับ" page is static (always book #1 and its price). `POST /fines/pay` pays the user's unpaid fine for that book, or records a settled fine at the book price. Admin-created fines work normally through the API/admin page.
- Reserving, renewing, paying now require login (the original demo allowed guests). Guests can still heart books (local only) and send feedback.
- If the books table is empty, the site keeps its built-in 4 books so it never breaks.
- Security: passwords are scrypt-hashed; sessions are random tokens stored hashed (7 days); login/register are rate-limited (20/min/IP); book text is HTML-escaped before the site renders it; cover values accept only colours/gradients. For a real deployment use HTTPS and set `CORS_ORIGIN`.
