// One graceful-shutdown routine for the API server and the export worker.
//
//   const shutdown = createGracefulShutdown({ name, graceMs, steps: [{ label, run }], log, exit });
//   installSignalHandlers(shutdown);                 // SIGTERM and SIGINT
//
// Order of the steps is the order they are given (first: stop taking new work, last: close databases).
// Every step is awaited; a step that throws is logged and the next one still runs. If the whole sequence is not
// finished within `graceMs` the process exits with code 1 (a supervisor sees the unclean stop); a clean finish
// exits with code 0. A second signal while shutting down is ignored (logged), so a double Ctrl+C cannot cut the
// grace period short by accident.
export const createGracefulShutdown = ({ name = "app", graceMs = 15000, steps = [], log = console, exit = (c) => process.exit(c) } = {}) => {
  let started = false;
  const info = (m) => (log.info || log.log)?.call(log, `[${name}] ${m}`);
  const warn = (m) => (log.warn || log.log)?.call(log, `[${name}] ${m}`);

  const shutdown = async (signal = "shutdown") => {
    if (started) { info(`${signal} received again, already shutting down`); return shutdown.done; }
    started = true;
    info(`${signal} received: shutting down (grace period ${Math.round(graceMs / 1000)} s)`);
    let timedOut = false;
    const force = setTimeout(() => { timedOut = true; warn("grace period exceeded: forcing exit"); exit(1); }, graceMs);
    force.unref?.();
    shutdown.done = (async () => {
      let failed = false;
      for (const step of steps) {
        if (timedOut) return;
        try {
          await step.run();
          info(`${step.label}: done`);
        } catch (e) {
          failed = true;
          warn(`${step.label}: failed (${e?.code || e?.message || e})`);
        }
      }
      clearTimeout(force);
      if (!timedOut) { info(failed ? "stopped (with errors)" : "stopped cleanly"); exit(failed ? 1 : 0); }
    })();
    return shutdown.done;
  };
  return shutdown;
};

// Registers the handler for SIGTERM and SIGINT on `proc` (injectable for tests). Returns a function that removes them.
export const installSignalHandlers = (shutdown, { proc = process, signals = ["SIGTERM", "SIGINT"] } = {}) => {
  const handlers = signals.map((s) => { const h = () => shutdown(s); proc.on(s, h); return [s, h]; });
  return () => handlers.forEach(([s, h]) => proc.removeListener(s, h));
};

// The usual HTTP step: stop accepting connections, drop idle keep-alive sockets, resolve when every in-flight
// request has finished. After `forceAfterMs` still-open connections are closed (the caller's grace period decides).
export const closeHttpServer = (server, { forceAfterMs } = {}) => new Promise((resolve) => {
  let timer = null;
  // A keep-alive socket whose request finishes AFTER close() began becomes idle but stays open (the client may hold it
  // for the keep-alive timeout), which would delay the stop: sweep idle sockets until the server is closed.
  const sweep = setInterval(() => server.closeIdleConnections?.(), 200);
  sweep.unref?.();
  server.close(() => { clearInterval(sweep); if (timer) clearTimeout(timer); resolve(); });
  server.closeIdleConnections?.();
  if (forceAfterMs) {
    timer = setTimeout(() => { server.closeAllConnections?.(); }, forceAfterMs);
    timer.unref?.();
  }
});
