import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { AddonContext, AddonEnableFunction } from '@wealthfolio/addon-sdk';
import { SnapTradeSyncPage } from './pages';
import {
  getAutoSyncSettings,
  hasCredentials,
  runBackgroundSync,
  STORAGE_LAST_AUTO_SYNC,
} from './lib/sync';

// The host owns a single React root per addon and mounts the route `component`
// itself, with no access to the addon context. Capture it at enable time so the
// route wrapper can hand it down. (Do NOT call createRoot yourself.)
let addonCtx: AddonContext | undefined;

const AddonRoute = () => (
  <QueryClientProvider client={addonCtx!.api.query.getClient() as QueryClient}>
    <SnapTradeSyncPage ctx={addonCtx!} />
  </QueryClientProvider>
);

/**
 * This addon has no `contributes` in manifest.json, so the host treats it as a
 * "pinned" addon: `enable()` runs at app startup (not on page visit) and the
 * runtime stays alive for the whole session. That lets us sync in the
 * background. The sidebar entry and route are therefore registered
 * programmatically here.
 */
function startBackgroundSync(ctx: AddonContext): () => void {
  let running = false;

  const tick = async () => {
    if (running) return;
    const { enabled, intervalMinutes } = await getAutoSyncSettings(ctx);
    if (!enabled) return;
    // Not set up yet — retry on the next tick rather than spamming errors.
    if (!(await hasCredentials(ctx))) return;

    const lastRaw = await ctx.api.storage.get(STORAGE_LAST_AUTO_SYNC);
    const last = lastRaw ? Date.parse(lastRaw) : 0;
    const due = !lastRaw || Date.now() - last >= intervalMinutes * 60_000;
    if (!due) return;

    running = true;
    try {
      await runBackgroundSync(ctx, () => {});
    } catch {
      // Error already logged and toasted by runBackgroundSync.
    } finally {
      running = false;
    }
  };

  // Sync shortly after the app starts, then check every minute against the
  // configured interval (so interval changes take effect without a restart).
  const initial = window.setTimeout(() => void tick(), 3000);
  const timer = window.setInterval(() => void tick(), 60_000);

  return () => {
    window.clearTimeout(initial);
    window.clearInterval(timer);
  };
}

const enable: AddonEnableFunction = (ctx) => {
  addonCtx = ctx;

  // Programmatic navigation registration (no `contributes` in the manifest).
  ctx.sidebar.addItem({
    id: 'snaptrade-sync-addon',
    label: 'SnapTrade Sync',
    route: '/addons/snaptrade-sync-addon',
    icon: 'plugs-connected',
    order: 100,
  });
  ctx.router.add({
    id: 'snaptrade-sync-addon',
    path: '/addons/snaptrade-sync-addon',
    component: AddonRoute,
  });

  const stopBackgroundSync = startBackgroundSync(ctx);

  ctx.onDisable(() => {
    stopBackgroundSync();
    addonCtx = undefined;
  });
};

export default enable;
