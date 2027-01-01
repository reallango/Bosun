/**
 * Next.js instrumentation hook. Stable since Next 15 (no config flag): the file is
 * invoked once per Node.js server process at startup.
 *
 * Creates/upgrades the database schema once per Node.js server process at
 * startup (retrying while rqlite comes up), so the poller and the UI never see
 * a half-initialised database. Host liveness and data collection are owned by
 * the poller process; the web server opens SSH only for user actions.
 */
export async function register() {
  // NEXT_RUNTIME is replaced at build time, so the edge bundle drops this
  // branch. Skip the production build phase.
  if (process.env.NEXT_RUNTIME === 'nodejs' && process.env.NEXT_PHASE !== 'phase-production-build') {
    // A throwaway test instance may raise the widget action and login rate limits (lib/utils/rate-limiter.ts).
    const { testLimitsEnabled } = await import('@/lib/utils/rate-limiter');
    if (testLimitsEnabled()) {
      console.warn('[boot] BOSUN_TEST_LIMITS=1 is set: the widget action and login rate limits are raised. This is for throwaway test instances only; unset it on a real install.');
    }
    // The bug report's "recent server errors" group: capture console.error from the start of the process.
    const { installConsoleErrorBuffer } = await import('@/lib/diagnostics/console-buffer');
    installConsoleErrorBuffer();
    const { ensureDatabase } = await import('@/lib/db/initialize');
    const { startWhenDatabaseReady } = await import('@/lib/db/start-when-ready');
    // Retries the initialisation until it works, then starts the engines once (a failed first attempt used to leave them off).
    void startWhenDatabaseReady(ensureDatabase, async () => {
        // API keys whose creator was deleted before user deletion revoked keys (lib/auth/api-key-orphans.ts).
        const { revokeApiKeysWithoutCreator } = await import('@/lib/auth/api-key-orphans');
        await revokeApiKeysWithoutCreator().catch(err => console.warn('[boot] revoking API keys without a creator failed:', err));
        // Every node keeps the packages' files on its own disk, written from the database (see lib/widgets/materialize.ts).
        const { startPackageFileSync } = await import('@/lib/widgets/materialize-db');
        startPackageFileSync();
        // Widget updates in the notification bell (the leader checks; see lib/widgets/update-check.ts).
        const { startWidgetUpdateCheck } = await import('@/lib/widgets/update-check');
        startWidgetUpdateCheck();
        // Self-update: where this node runs, closing a finished rolling update, and new Bosun images (lib/update/rollout.ts).
        const { startUpdateTasks } = await import('@/lib/update/rollout');
        startUpdateTasks();
        // Retry bundled widget upgrades deferred while a rolling update left a node behind (lib/widgets/bundled-seed.ts).
        const { startBundledSeedRetry } = await import('@/lib/widgets/bundled-seed');
        startBundledSeedRetry();
        // The installed OS packages, for the adapters of this web process (lib/os/web-source.ts).
        const { startOsPackageRefresh } = await import('@/lib/os/web-source');
        startOsPackageRefresh();
        // Retry bundled OS package upgrades deferred while a rolling update left a node behind (lib/os/bundled-seed.ts).
        const { startOsSeedRetry } = await import('@/lib/os/bundled-seed');
        startOsSeedRetry();
        // Schedules: the leader runs what widget packages declare (lib/schedules/engine.ts).
        const { startScheduleEngine } = await import('@/lib/schedules/engine');
        startScheduleEngine();
        // Widget cameras: the leader records the pictures their packages' cameras send (lib/widgets/camera/engine.ts).
        const { startCameraEngine } = await import('@/lib/widgets/camera/engine');
        startCameraEngine();
        // Reachability gates: the leader checks the URLs they watch and stops or starts their resources (lib/reachability/engine.ts).
        const { startReachabilityEngine } = await import('@/lib/reachability/engine');
        startReachabilityEngine();
        // Cross-server transfers this node was running before it stopped are marked failed: interrupted (source untouched).
        const { recoverInterruptedTransfers } = await import('@/lib/transfer/runner');
        await recoverInterruptedTransfers();
      })
      .catch(err => console.error('[boot] starting the engines failed:', err));
  }
}
