// PM2 example for production (NOT installed or started by this repository):
//   pm2 start ecosystem.config.cjs && pm2 save
// The API and the export worker are separate processes; the worker needs the same .env (DATABASE_URL, REDIS_*, JWT_SECRET)
// plus EXPORTS_ENABLED=true. Memory cap restarts a misbehaving worker; BullMQ then resumes its job.
module.exports = {
  apps: [
    { name: "farmyieldiq-api", script: "server.js", instances: 1, kill_timeout: 20000, env: { NODE_ENV: "production" } }, // > SHUTDOWN_GRACE_MS (15 s)
    {
      name: "farmyieldiq-export-worker",
      script: "src/workers/exportWorker.js",
      instances: 1,
      max_memory_restart: "1024M",
      kill_timeout: 65000, // lets the running export finish on a graceful stop
      env: { NODE_ENV: "production" },
    },
  ],
};
