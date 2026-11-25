import { useEffect, useId, useState, type ReactNode } from 'react';
import { adminGoogleClient, loadSharedGoogleClientId } from '../lib/adapters/google';

export function GoogleConnectionSettings({ children }: { children: ReactNode }) {
  const id = useId();
  const [tab, setTab] = useState<'admin' | 'user' | null>(null);
  const [status, setStatus] = useState<{ configured: boolean; canRemove: boolean } | null>(null);
  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  const [setupKey, setSetupKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const configured = status?.configured === true;
  const activeTab = configured ? tab ?? 'user' : 'admin';

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError('');
    try { await fn(); } catch (e) { setError((e as Error).message); } finally {
      setClientSecret('');
      setSetupKey('');
      setBusy(false);
    }
  };

  const checkStatus = () => run(async () => {
    const result = await adminGoogleClient({ action: 'status' });
    if (result.configured) await loadSharedGoogleClientId();
    setStatus(result);
  });
  useEffect(() => { void checkStatus(); }, []);

  const save = () => run(async () => {
    const result = await adminGoogleClient({ action: 'set', clientId: clientId.trim(), clientSecret: clientSecret.trim(), setupKey: setupKey.trim() });
    await loadSharedGoogleClientId();
    setTab('admin');
    setStatus(result);
    setClientId('');
    setNotice('Credentials saved. Open the User tab to connect Google Calendar.');
  });

  const remove = () => {
    if (!confirm('Remove the shared Google credentials? Everyone will need to reconnect after an admin adds a new pair.')) return;
    void run(async () => {
      const result = await adminGoogleClient({ action: 'remove', setupKey: setupKey.trim() || undefined });
      await loadSharedGoogleClientId();
      setStatus(result);
      setNotice(result.configured ? 'Credentials changed. Check the current setup before removing again.' : 'Credentials removed.');
    });
  };
  const keyField = (
    <label className="flex flex-col gap-1 text-[13px]">
      Admin setup key
      <input type="password" autoComplete="off" value={setupKey} onChange={(e) => setSetupKey(e.target.value)} />
    </label>
  );

  return (
    <>
      <div className="flex gap-2 mb-3" role="tablist" aria-label="Google Calendar connection" onKeyDown={(e) => {
        if (!configured || busy || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
        const next = e.key === 'Home' ? 'admin' : e.key === 'End' ? 'user' : activeTab === 'admin' ? 'user' : 'admin';
        e.preventDefault();
        setTab(next);
        document.getElementById(id + '-' + next)?.focus();
      }}>
        {(['admin', 'user'] as const).map((item) => (
          <button key={item} id={id + '-' + item} type="button" role="tab" aria-selected={activeTab === item}
            aria-controls={id + '-' + item + '-panel'} tabIndex={activeTab === item ? 0 : -1}
            disabled={item === 'user' && (!configured || busy)}
            className={`btn flex-1 ${activeTab === item ? 'btn-primary' : ''}`} onClick={() => setTab(item)}>
            {item === 'admin' ? 'Admin' : 'User'}
          </button>
        ))}
      </div>
      <div id={id + '-admin-panel'} role="tabpanel" aria-labelledby={id + '-admin'} hidden={activeTab !== 'admin'}>
        {configured ? (
          <form onSubmit={(e) => { e.preventDefault(); remove(); }} className="flex flex-col gap-3">
            {['Google client ID', 'Google client secret'].map((label) => (
              <label key={label} className="flex flex-col gap-1 text-[13px]">
                {label}
                <input className="opacity-70 tracking-widest" value="••••••••" readOnly disabled />
              </label>
            ))}
            <p className="text-[12.5px] muted">Credentials saved. Remove the pair before adding new credentials. {status.canRemove ? 'Your Calendar connection allows you to remove them.' : 'Connect Google Calendar or enter the admin setup key to remove them.'}</p>
            {!status.canRemove && keyField}
            <div className="flex flex-wrap gap-2">
              <button className="btn" type="button" disabled>Edit credentials</button>
              <button className="btn btn-danger" disabled={busy || (!status.canRemove && !setupKey.trim())}>{busy ? 'Removing…' : 'Remove credentials'}</button>
            </div>
          </form>
        ) : (
          <form onSubmit={(e) => { e.preventDefault(); save(); }} className="flex flex-col gap-3">
            <p className="text-[13px] muted">Save the ID and secret from the same Google Cloud Web OAuth client to unlock the User tab.</p>
            {keyField}
            <label className="flex flex-col gap-1 text-[13px]">
              Google client ID
              <input autoComplete="off" spellCheck={false} value={clientId} onChange={(e) => setClientId(e.target.value)} />
            </label>
            <label className="flex flex-col gap-1 text-[13px]">
              Google client secret
              <input type="password" autoComplete="off" value={clientSecret} onChange={(e) => setClientSecret(e.target.value)} />
            </label>
            <button className="btn btn-primary" disabled={!status || busy || !clientId.trim() || !clientSecret.trim() || !setupKey.trim()}>{busy ? 'Working…' : 'Save credentials'}</button>
          </form>
        )}

        {notice && <div className="mt-3 text-[12.5px] text-[var(--ok)]" role="status">{notice}</div>}
        {error && <div className="mt-3 text-[12.5px] text-[var(--bad)]" role="alert">{error}</div>}
        {!status && error && <button className="btn mt-2" type="button" onClick={() => void checkStatus()}>Check setup again</button>}
      </div>
      <div id={id + '-user-panel'} role="tabpanel" aria-labelledby={id + '-user'} hidden={activeTab !== 'user'}>
        {activeTab === 'user' && children}
      </div>
    </>
  );
}
