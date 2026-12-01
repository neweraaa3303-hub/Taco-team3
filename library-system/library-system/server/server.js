'use strict';
const { createApp } = require('./app');

const PORT = Number(process.env.PORT) || 3000;
const { app, db } = createApp();
const server = app.listen(PORT, () => {
  console.log(`Digital Library running:  http://localhost:${PORT}   (admin: /admin)`);
});
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => server.close(() => { db.close(); process.exit(0); }));
}
