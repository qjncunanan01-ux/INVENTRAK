const { app, seedDatabase } = require('./app');
const { db } = require('./db');
const { reSeedFromRemote } = require('./audit');
const { sqliteSnapshot, buildEnvelope } = require('./governance/backup');
const backupRemote = require('./governance/backup-remote');

// Build identity for GET /api/meta (first-boot time of this container).
process.env.INVENTRAK_STARTED_AT = new Date().toISOString();
// Did this boot write the packaged demo catalog? If so there is no real data in
// this container to snapshot (see the scheduler call below).
const seededDemo = seedDatabase();
// Durable audit trail: best-effort remote snapshot re-seed before serving
// (a no-op unless AUDIT_REMOTE_* is configured). Never blocks boot.
reSeedFromRemote().catch(() => {});
// Scheduled snapshots into the durable store (governance/backup-remote.js).
// Started by the entrypoint, never by app.js, so a test that boots the app
// object leaves no timer behind. The first snapshot lands ~a minute after boot
// (not a full interval later), so it is taken even when the process is asleep
// soon after — and not at all on a boot that just seeded the demo catalog,
// which has nothing real to snapshot.
backupRemote.startScheduler(
  () => buildEnvelope({ driver: 'sqlite', tables: sqliteSnapshot(), generatedBy: 'schedule' }),
  { seededDemo },
);
const PORT = process.env.PORT || 4001;
const server = app.listen(PORT, () => console.log(`Backend server running on ${PORT}`));

function shutdown(signal) {
  console.log(`${signal} received, shutting down gracefully...`);
  backupRemote.stopScheduler();
  server.close(() => {
    console.log('HTTP server closed');
    db.close();
    console.log('Database connection closed');
    process.exit(0);
  });

  // Force close after 10 seconds
  setTimeout(() => {
    console.error('Could not close connections in time, forcefully shutting down');
    process.exit(1);
  }, 10000);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
