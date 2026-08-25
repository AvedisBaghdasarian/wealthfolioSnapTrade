import { useCallback, useEffect, useState } from 'react';
import type { AddonContext } from '@wealthfolio/addon-sdk';
import {
  SECRET_CLIENT_ID,
  SECRET_CONSUMER_KEY,
  getAutoSyncSettings,
  getIncludeBanking,
  getIncludePaper,
  getLastSyncTime,
  getTransactionMode,
  runSyncWithGuard,
  setAutoSyncSettings,
  setIncludeBanking,
  setIncludePaper,
  setTransactionMode,
  type SyncResult,
} from '../lib/sync';

export function SnapTradeSyncPage({ ctx }: { ctx: AddonContext }) {
  const [clientId, setClientId] = useState('');
  const [consumerKey, setConsumerKey] = useState('');
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [status, setStatus] = useState('');
  const [result, setResult] = useState<SyncResult | null>(null);
  const [error, setError] = useState('');
  const [autoSyncEnabled, setAutoSyncEnabled] = useState(true);
  const [autoSyncInterval, setAutoSyncInterval] = useState(5);
  const [lastSync, setLastSync] = useState<string | null>(null);
  const [includePaper, setIncludePaperState] = useState(false);
  const [includeBanking, setIncludeBankingState] = useState(true);
  const [transactionMode, setTransactionModeState] = useState(false);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const [storedClientId, storedConsumerKey, settings, lastSyncTime, paper, banking, transactions] = await Promise.all([
        ctx.api.secrets.get(SECRET_CLIENT_ID),
        ctx.api.secrets.get(SECRET_CONSUMER_KEY),
        getAutoSyncSettings(ctx),
        getLastSyncTime(ctx),
        getIncludePaper(ctx),
        getIncludeBanking(ctx),
        getTransactionMode(ctx),
      ]);
      if (cancelled) return;
      setClientId(storedClientId ?? '');
      setConsumerKey(storedConsumerKey ?? '');
      setAutoSyncEnabled(settings.enabled);
      setAutoSyncInterval(settings.intervalMinutes);
      setLastSync(lastSyncTime);
      setIncludePaperState(paper);
      setIncludeBankingState(banking);
      setTransactionModeState(transactions);
      setLoaded(true);
    })();
    // Keep the "last sync" read fresh while this page is open.
    const refreshTimer = window.setInterval(async () => {
      if (cancelled) return;
      setLastSync(await getLastSyncTime(ctx));
    }, 60_000);
    return () => {
      cancelled = true;
      window.clearInterval(refreshTimer);
    };
  }, [ctx]);

  const saveCredentials = useCallback(async () => {
    if (!clientId.trim() || !consumerKey.trim()) {
      setError('Client ID and Consumer Key are both required.');
      return;
    }
    setSaving(true);
    setError('');
    try {
      await ctx.api.secrets.set(SECRET_CLIENT_ID, clientId.trim());
      await ctx.api.secrets.set(SECRET_CONSUMER_KEY, consumerKey.trim());
      ctx.api.toast.success('SnapTrade credentials saved');
    } catch (err) {
      setError(`Could not save credentials: ${String(err)}`);
    } finally {
      setSaving(false);
    }
  }, [clientId, consumerKey, ctx]);

  const saveAutoSyncSettings = useCallback(
    async (enabled: boolean, intervalMinutes: number) => {
      try {
        await setAutoSyncSettings(ctx, { enabled, intervalMinutes });
        ctx.api.toast.success(
          enabled
            ? `Auto-sync every ${intervalMinutes} min while the app is open`
            : 'Auto-sync turned off',
        );
      } catch (err) {
        setError(`Could not save auto-sync settings: ${String(err)}`);
      }
    },
    [ctx],
  );

  const runSync = useCallback(async () => {
    setSyncing(true);
    setError('');
    setStatus('Starting…');
    setResult(null);
    try {
      const syncResult = await runSyncWithGuard(ctx, setStatus);
      if (!syncResult) {
        setError('A sync is already in progress.');
      } else {
        setResult(syncResult);
        setLastSync(await getLastSyncTime(ctx));
        ctx.api.toast.success(
          `SnapTrade sync complete: ${syncResult.accounts.length} account(s)`,
        );
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setError(message);
      ctx.api.toast.error(`SnapTrade sync failed: ${message}`);
    } finally {
      setSyncing(false);
      setStatus('');
    }
  }, [ctx]);

  return (
    <div className="p-6 max-w-4xl mx-auto space-y-6">
      <div>
        <h1 className="text-2xl font-semibold">SnapTrade Sync</h1>
        <p className="text-muted-foreground">
          Import your current brokerage holdings using the free SnapTrade Personal plan. Data is
          read-only and only ever travels from SnapTrade into Wealthfolio.
        </p>
      </div>

      <section className="border rounded-lg p-6 space-y-4">
        <h2 className="text-lg font-semibold">1. Credentials</h2>
        <p className="text-sm text-muted-foreground">
          Create a free Personal API key at{' '}
          <a
            className="underline"
            href="https://dashboard.snaptrade.com"
            target="_blank"
            rel="noreferrer"
          >
            dashboard.snaptrade.com
          </a>{' '}
          (Dashboard → API Key) and enter the Client ID and Consumer Key below. They are stored in
          your system keyring, never on disk.
        </p>
        <div className="grid gap-4 sm:grid-cols-2">
          <label className="block">
            <span className="text-sm font-medium">Client ID</span>
            <input
              type="text"
              className="mt-1 w-full border rounded px-3 py-2 text-sm"
              value={clientId}
              onChange={(event) => setClientId(event.target.value)}
              placeholder="e.g. 12345678"
              autoComplete="off"
            />
          </label>
          <label className="block">
            <span className="text-sm font-medium">Consumer Key</span>
            <input
              type="password"
              className="mt-1 w-full border rounded px-3 py-2 text-sm"
              value={consumerKey}
              onChange={(event) => setConsumerKey(event.target.value)}
              placeholder="e.g. abcdef123456"
              autoComplete="off"
            />
          </label>
        </div>
        <button
          className="px-4 py-2 text-sm font-medium border rounded disabled:opacity-50"
          onClick={saveCredentials}
          disabled={saving}
        >
          {saving ? 'Saving…' : 'Save credentials'}
        </button>
      </section>

      <section className="border rounded-lg p-6 space-y-4">
        <h2 className="text-lg font-semibold">2. Auto-sync</h2>
        <p className="text-sm text-muted-foreground">
          Syncs automatically once when Wealthfolio opens and then on an interval while the app
          is running. This addon runs in the background — you don't need to keep this page open.
        </p>
        <div className="flex flex-wrap items-center gap-6">
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              className="h-4 w-4"
              checked={autoSyncEnabled}
              onChange={(event) => {
                setAutoSyncEnabled(event.target.checked);
                void saveAutoSyncSettings(event.target.checked, autoSyncInterval);
              }}
            />
            Auto-sync
          </label>
          <label className="flex items-center gap-2 text-sm">
            Every
            <input
              type="number"
              min={1}
              className="w-20 border rounded px-2 py-1 text-sm"
              value={autoSyncInterval}
              onChange={(event) => {
                const value = Math.max(1, Number.parseInt(event.target.value, 10) || 1);
                setAutoSyncInterval(value);
                void saveAutoSyncSettings(autoSyncEnabled, value);
              }}
            />
            minutes
          </label>
          {lastSync && (
            <span className="text-sm text-muted-foreground">
              Last sync: {new Date(lastSync).toLocaleString()}
            </span>
          )}
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              className="h-4 w-4"
              checked={transactionMode}
              onChange={(event) => {
                setTransactionModeState(event.target.checked);
                void setTransactionMode(ctx, event.target.checked);
              }}
            />
            Use transaction mode for investment accounts
          </label>
        </div>
      </section>

      <section className="border rounded-lg p-6 space-y-4">
        <h2 className="text-lg font-semibold">3. Sync now</h2>
        <p className="text-sm text-muted-foreground">
          Investment accounts use current holdings by default. Enable transaction mode above to
          import activity instead. Bank and credit accounts always use transaction mode.
        </p>
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            className="h-4 w-4"
            checked={includePaper}
            onChange={(event) => {
              setIncludePaperState(event.target.checked);
              void setIncludePaper(ctx, event.target.checked);
            }}
          />
          Include paper (simulated/sandbox) accounts
        </label>
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            className="h-4 w-4"
            checked={includeBanking}
            onChange={(event) => {
              setIncludeBankingState(event.target.checked);
              void setIncludeBanking(ctx, event.target.checked);
            }}
          />
          Track bank &amp; credit accounts (checking, savings, credit cards — transaction mode)
        </label>
        <button
          className="px-4 py-2 text-sm font-medium bg-primary text-primary-foreground rounded disabled:opacity-50"
          onClick={runSync}
          disabled={syncing || !loaded}
        >
          {syncing ? 'Syncing…' : 'Sync now'}
        </button>
        {status && <p className="text-sm text-muted-foreground">{status}</p>}
        {error && <p className="text-sm text-red-600">{error}</p>}
      </section>

      {result && result.accounts.length > 0 && (
        <section className="border rounded-lg overflow-hidden">
          <table className="w-full text-sm">
            <thead className="text-left bg-muted">
              <tr>
                <th className="px-4 py-2 font-medium">Account</th>
                <th className="px-4 py-2 font-medium">Status</th>
                <th className="px-4 py-2 font-medium">Mode</th>
                <th className="px-4 py-2 font-medium">Fetched</th>
                <th className="px-4 py-2 font-medium">Saved</th>
              </tr>
            </thead>
            <tbody>
              {result.accounts.map((account) => (
                <tr key={account.snapTradeAccountId} className="border-t">
                  <td className="px-4 py-2">
                    {account.name}
                    {account.created && (
                      <span className="ml-2 text-xs text-muted-foreground">created</span>
                    )}
                  </td>
                  <td className="px-4 py-2">linked</td>
                  <td className="px-4 py-2">{account.mode}</td>
                  <td className="px-4 py-2">{account.fetched}</td>
                  <td className="px-4 py-2">{account.imported}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}
    </div>
  );
}
