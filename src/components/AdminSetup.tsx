import { useEffect, useState } from 'react';
import { adminGoogleClient, loadSharedGoogleClientId } from '../lib/adapters/google';

export function AdminSetupModal({ onClose, onChanged }: { onClose: () => void; onChanged: () => void }) {
  const [status, setStatus] = useState<{ configured: boolean; canRemove: boolean } | null>(null);
  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  const [setupKey, setSetupKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError('');
    try { await fn(); } catch (e) { setError((e as Error).message); } finally {
      setClientSecret('');
      setSetupKey('');
      setBusy(false);
    }
  };

  useEffect(() => {
    run(async () => setStatus(await adminGoogleClient({ action: 'status' })));
  }, []);

  const save = () => run(async () => {
    setStatus(await adminGoogleClient({ action: 'set', clientId: clientId.trim(), clientSecret: clientSecret.trim(), setupKey: setupKey.trim() }));
    setClientId('');
    setNotice('Credentials saved. Test users can now try Connect Google Calendar.');
    await loadSharedGoogleClientId();
    onChanged();
  });

  const remove = () => {
    if (!confirm('Remove the shared Google credentials? Everyone will need to reconnect after an admin adds a new pair.')) return;
    void run(async () => {
      const result = await adminGoogleClient({ action: 'remove', setupKey: setupKey.trim() || undefined });
      setStatus(result);
      setNotice(result.configured ? 'Credentials changed. Check the current setup before removing again.' : 'Credentials removed.');
      await loadSharedGoogleClientId();
      onChanged();
    });
  };
  const keyField = (
    <label className="flex flex-col gap-1 text-[13px]">
      Admin setup key
      <input type="password" autoComplete="off" value={setupKey} onChange={(e) => setSetupKey(e.target.value)} />
    </label>
  );

  return (
    <div className="fixed inset-0 z-[60] bg-black/40 grid place-items-center p-4" onClick={onClose}>
      <div className="panel w-full max-w-sm p-5" role="dialog" aria-modal="true" aria-label="Google sign-in setup" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between mb-3">
          <h2 className="text-lg font-semibold">Google sign-in setup</h2>
          <button className="btn !py-0.5" onClick={onClose} aria-label="Close">✕</button>
        </div>

        {status === null && !error && <p className="text-[13px] muted">Checking…</p>}

        {status?.configured && (
          <form onSubmit={(e) => { e.preventDefault(); remove(); }} className="flex flex-col gap-3">
            {['Google client ID', 'Google client secret'].map((label) => (
              <div key={label} className="tile px-3 py-2.5 flex items-center gap-2">
                <span className="text-[13.5px] font-medium">{label}</span>
                <span className="ml-auto text-[13px] muted tracking-widest" aria-label="Saved and hidden">••••••••</span>
              </div>
            ))}
            <p className="text-[12.5px] muted">Remove the saved pair before adding new credentials. {status.canRemove ? 'Your Calendar connection allows you to remove them.' : 'Connect Google Calendar or enter the admin setup key to remove them.'}</p>
            {!status.canRemove && keyField}
            <button className="btn btn-danger self-start" disabled={busy || (!status.canRemove && !setupKey.trim())}>{busy ? 'Removing…' : 'Remove credentials'}</button>
          </form>
        )}

        {status && !status.configured && (
          <form onSubmit={(e) => { e.preventDefault(); save(); }} className="flex flex-col gap-3">
            <p className="text-[13px] muted">Use the ID and secret from the same Google Cloud Web OAuth client.</p>
            {keyField}
            <label className="flex flex-col gap-1 text-[13px]">
              Google client ID
              <input autoComplete="off" spellCheck={false} value={clientId} onChange={(e) => setClientId(e.target.value)} />
            </label>
            <label className="flex flex-col gap-1 text-[13px]">
              Google client secret
              <input type="password" autoComplete="off" value={clientSecret} onChange={(e) => setClientSecret(e.target.value)} />
            </label>
            <button className="btn btn-primary" disabled={busy || !clientId.trim() || !clientSecret.trim() || !setupKey.trim()}>{busy ? 'Saving…' : 'Save credentials'}</button>
          </form>
        )}

        {notice && <div className="mt-3 text-[12.5px] text-[var(--ok)]" role="status">{notice}</div>}
        {error && <div className="mt-3 text-[12.5px] text-[var(--bad)]" role="alert">{error}</div>}
      </div>
    </div>
  );
}
