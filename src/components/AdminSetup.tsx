// Setup popup for the shared Google client ID.
// Not set → paste and save. Set → shows only that it's set (never the ID), with Remove. To change it: Remove, then add.
import { useEffect, useState } from 'react';
import { adminGoogleClient, loadSharedGoogleClientId } from '../lib/adapters/google';

export function AdminSetupModal({ onClose, onChanged }: { onClose: () => void; onChanged: () => void }) {
  const [configured, setConfigured] = useState<boolean | null>(null);
  const [clientId, setClientId] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError('');
    try { await fn(); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };

  useEffect(() => {
    run(async () => setConfigured((await adminGoogleClient({ action: 'status' })).configured));
  }, []);

  const save = () => run(async () => {
    await adminGoogleClient({ action: 'set', clientId: clientId.trim() });
    setClientId('');
    setConfigured(true);
    setNotice('Client ID saved. Test users can now click Connect Google Calendar.');
    await loadSharedGoogleClientId();
    onChanged();
  });

  const remove = () => run(async () => {
    if (!confirm('Remove the Google client ID? Test users won’t be able to sign in until a new one is added.')) return;
    await adminGoogleClient({ action: 'remove' });
    setConfigured(false);
    setNotice('Client ID removed. You can add a new one.');
    await loadSharedGoogleClientId();
    onChanged();
  });

  return (
    <div className="fixed inset-0 z-[60] bg-black/40 grid place-items-center p-4" onClick={onClose}>
      <div className="panel w-full max-w-sm p-5" role="dialog" aria-modal="true" aria-label="Google sign-in setup" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between mb-3">
          <h2 className="text-lg font-semibold">Google sign-in setup</h2>
          <button className="btn !py-0.5" onClick={onClose} aria-label="Close">✕</button>
        </div>

        {configured === null && !error && <p className="text-[13px] muted">Checking…</p>}

        {configured === true && (
          <div className="flex flex-col gap-3">
            <div className="tile px-3 py-2.5 flex items-center gap-2">
              <span className="w-2 h-2 rounded-full bg-[var(--ok)]" />
              <span className="text-[13.5px] font-medium">Google client ID is set</span>
              <span className="ml-auto text-[13px] muted tracking-widest" aria-label="hidden">••••••••</span>
            </div>
            <p className="text-[12.5px] muted">The ID can’t be viewed or edited. Test users of your Google Cloud app can sign in. To use a different ID, remove this one and add the new one.</p>
            <button className="btn btn-danger self-start" disabled={busy} onClick={remove}>{busy ? 'Removing…' : 'Remove client ID'}</button>
          </div>
        )}

        {configured === false && (
          <form onSubmit={(e) => { e.preventDefault(); save(); }} className="flex flex-col gap-3">
            <p className="text-[13px] muted">No client ID is set. Paste the Web application client ID from Google Cloud. After saving, it can’t be viewed, only removed.</p>
            <input autoFocus autoComplete="off" spellCheck={false} aria-label="Google OAuth client ID" placeholder="123456-abc….apps.googleusercontent.com"
              value={clientId} onChange={(e) => setClientId(e.target.value)} />
            <button className="btn btn-primary" disabled={busy || !clientId.trim()}>{busy ? 'Saving…' : 'Save client ID'}</button>
          </form>
        )}

        {notice && <div className="mt-3 text-[12.5px] text-[var(--ok)]" role="status">{notice}</div>}
        {error && <div className="mt-3 text-[12.5px] text-[var(--bad)]" role="alert">{error}</div>}
      </div>
    </div>
  );
}
