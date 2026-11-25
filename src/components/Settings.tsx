import { useEffect, useState } from 'react';
import { store, useStore, reseedSample, connectGoogle, localGeminiModel, useSampleMode, useGooglePushStatus } from '../state';
import { loadFeedback, wipeAll } from '../lib/persistence';
import { DEFAULT_PREFS } from '../lib/store';
import { allowsLocalGoogleClientOverride, configuredWebGoogleClientId, signOutGoogle, isDesktopApp } from '../lib/adapters/google';
import { fmtDay, dateKey, fmtClock } from '../lib/time';
import { AdminSetupModal } from './AdminSetup';

function Modal({ title, onClose, children }: { title: string; onClose: () => void; children: React.ReactNode }) {
  return (
    <div className="fixed inset-0 z-50 bg-black/40 grid place-items-center p-4" onClick={onClose}>
      <div className="panel rounded-xl w-full max-w-lg max-h-[90vh] overflow-y-auto scroll-thin p-4" onClick={(e) => e.stopPropagation()} role="dialog" aria-label={title}>
        <div className="flex items-center justify-between mb-3">
          <h2 className="text-lg font-semibold">{title}</h2>
          <button className="btn !py-0.5" onClick={onClose} aria-label="Close">✕</button>
        </div>
        {children}
      </div>
    </div>
  );
}

const Row = ({ label, children, hint }: { label: string; children: React.ReactNode; hint?: string }) => (
  <label className="flex flex-col gap-1 mb-3">
    <span className="text-[13px] font-medium">{label}</span>
    {children}
    {hint && <span className="text-[12px] muted">{hint}</span>}
  </label>
);

export function SettingsModal({ onClose }: { onClose: () => void }) {
  const { prefs, syncStatus } = useStore();
  const [key, setKey] = useState(prefs.geminiApiKey);
  const [err, setErr] = useState('');
  const [connecting, setConnecting] = useState(false);
  const appClientId = configuredWebGoogleClientId();
  const localClientSetup = allowsLocalGoogleClientOverride();
  const [adminOpen, setAdminOpen] = useState(false);
  const [, refresh] = useState(0);
  const push = useGooglePushStatus();
  const [hostedWebhook, setHostedWebhook] = useState<string | null>(null);
  useEffect(() => {
    if (location.protocol !== 'https:') return;
    const controller = new AbortController();
    fetch('/api/calendar-push', { cache: 'no-store', signal: controller.signal })
      .then((res) => res.ok ? res.json() : null)
      .then((config) => { if (config?.webhookUrl) setHostedWebhook(config.webhookUrl); })
      .catch(() => {});
    return () => controller.abort();
  }, []);
  const webhookUrl = push.webhookUrl ?? hostedWebhook;
  const set = (patch: Partial<typeof prefs>) => store.set({ prefs: { ...store.state.prefs, ...patch } });

  return (
    <Modal title="Settings" onClose={onClose}>
      <section className="mb-4">
        <h3 className="text-[12px] uppercase tracking-wide muted mb-2">AI engine</h3>
        <Row label="Gemini API key" hint={localGeminiModel ? `Leave empty to use the local server's ${localGeminiModel} configuration.` : 'From Google AI Studio. Stored only on this device. Leave empty to use the offline engine.'}>
          <div className="flex gap-2">
            <input type="password" className="flex-1" value={key} onChange={(e) => setKey(e.target.value)} placeholder="Paste your key" autoComplete="off" />
            <button className="btn" onClick={() => set({ geminiApiKey: key.trim() })}>Save</button>
            {prefs.geminiApiKey && <button className="btn" onClick={() => { setKey(''); set({ geminiApiKey: '' }); }}>Remove</button>}
          </div>
        </Row>
        <Row label="Model ID" hint={localGeminiModel && !prefs.geminiApiKey ? 'Set GEMINI_MODEL in .env.local to change the local server model.' : undefined}>
          <input value={localGeminiModel && !prefs.geminiApiKey ? localGeminiModel : prefs.geminiModel} disabled={!!localGeminiModel && !prefs.geminiApiKey} onChange={(e) => set({ geminiModel: e.target.value })} />
        </Row>
        <div className="rounded-md bg-[var(--warn-soft)] text-[var(--warn)] px-2.5 py-2 text-[12.5px]">
          Privacy: on the Gemini free tier, Google may use prompts to improve its products. Prompts include event titles, times and attendee first names (never emails or descriptions unless you ask about an invite's agenda). Sample mode avoids sending real data; for real calendars use a paid key.
        </div>
      </section>

      <section className="mb-4">
        <h3 className="text-[12px] uppercase tracking-wide muted mb-2">Calendar</h3>
        <div className="flex gap-2 mb-2">
          <button className={`btn ${prefs.mode === 'sample' ? 'btn-primary' : ''}`} onClick={() => useSampleMode()}>Sample week</button>
          <button className={`btn ${prefs.mode === 'live' ? 'btn-primary' : ''}`} disabled={connecting || (!localClientSetup && !appClientId)} onClick={async () => {
            setErr('');
            setConnecting(true);
            try { await connectGoogle(null, true); } catch (e) { setErr((e as Error).message); }
            finally { setConnecting(false); }
          }}>{connecting ? 'Connecting…' : 'Connect Google Calendar'}</button>
        </div>
        {localClientSetup ? <Row label={appClientId ? 'Google OAuth client override (optional)' : 'Google OAuth client ID'} hint={isDesktopApp()
          ? 'A "Desktop app" OAuth client from your Google Cloud project (Testing mode, with yourself as a test user). Sign-in opens in your browser.'
          : appClientId ? 'Leave blank to use the OAuth client configured for this app.'
          : `A "Web application" OAuth client from your Google Cloud project (Testing mode, with yourself as a test user). Add ${location.origin} as an authorised JavaScript origin.`}>
          <input value={prefs.googleClientId} onChange={(e) => set({ googleClientId: e.target.value.trim() })} placeholder={appClientId ? 'Use the app’s Google OAuth client' : 'xxxx.apps.googleusercontent.com'} />
        </Row> : (
          <div className="flex flex-wrap items-center justify-between gap-2 mb-3 text-[12.5px]">
            <span className="muted">{appClientId
              ? 'Sign in with the Google account whose calendar you want to connect.'
              : 'Waiting for an admin to configure Google Calendar sign-in.'}</span>
            <button type="button" className="underline" onClick={() => setAdminOpen(true)}>Admin setup</button>
          </div>
        )}
        {localClientSetup && !isDesktopApp() && (
          <div className="-mt-2 mb-3 text-[12px] muted">Hosted site admin? <button type="button" className="underline" onClick={() => setAdminOpen(true)}>Admin setup</button> (needs the deployed server or <code>vercel dev</code>)</div>
        )}
        {adminOpen && <AdminSetupModal onClose={() => setAdminOpen(false)} onChanged={() => refresh((n) => n + 1)} />}
        {isDesktopApp() && (
          <Row label="Google OAuth client secret" hint="From the same Desktop app client. Google treats desktop secrets as non-confidential; it is stored only on this computer.">
            <input type="password" value={prefs.googleClientSecret} onChange={(e) => set({ googleClientSecret: e.target.value.trim() })} placeholder="GOCSPX-…" autoComplete="off" />
          </Row>
        )}
        {err && <div className="text-[var(--bad)] text-[13px] mb-2">{err}</div>}
        <div className="text-[12.5px] muted mb-2">{syncStatus}</div>
        <div className="tile rounded-md mb-2 px-2.5 py-2 text-[12.5px]">
          <div className="font-medium">Google Calendar webhook</div>
          <div className="muted" role="status">{prefs.mode === 'sample' && !webhookUrl && location.protocol !== 'https:' ? 'Requires a deployed HTTPS endpoint' : push.message}</div>
          <input className="mt-1 w-full" aria-label="Webhook URL" readOnly
            value={webhookUrl ?? ''} placeholder="Configured webhook URL appears here" />
        </div>
        {prefs.mode === 'live' && <button className="btn" onClick={() => { signOutGoogle(); useSampleMode(); }}>Disconnect Google</button>}
        {prefs.mode === 'sample' && <button className="btn" onClick={() => reseedSample()}>Reset sample week</button>}
      </section>

      <section className="mb-4">
        <h3 className="text-[12px] uppercase tracking-wide muted mb-2">Working time</h3>
        <div className="grid grid-cols-3 gap-2">
          <Row label="Time zone"><input value={prefs.timezone} onChange={(e) => set({ timezone: e.target.value })} onBlur={(e) => { try { Intl.DateTimeFormat('en', { timeZone: e.target.value }); } catch { set({ timezone: DEFAULT_PREFS.timezone }); } }} /></Row>
          <Row label="Work starts"><input type="number" min={0} max={23} value={prefs.workStart} onChange={(e) => set({ workStart: Number(e.target.value) })} /></Row>
          <Row label="Work ends"><input type="number" min={1} max={24} value={prefs.workEnd} onChange={(e) => set({ workEnd: Number(e.target.value) })} /></Row>
        </div>
        <Row label="Weekly meeting budget (hours)" hint="Bookings that push you over it come with trade-off suggestions.">
          <input type="number" min={1} max={60} value={prefs.meetingBudgetHours} onChange={(e) => set({ meetingBudgetHours: Number(e.target.value) })} />
        </Row>
      </section>

      <section className="mb-4">
        <h3 className="text-[12px] uppercase tracking-wide muted mb-2">What I've learned about you</h3>
        {prefs.learned.length === 0 && <div className="text-[13px] muted">Nothing yet — I learn from the slots you pick.</div>}
        {prefs.learned.map((l) => (
          <div key={l} className="flex items-center justify-between text-[13px] py-1">
            <span>{l}</span>
            <button className="btn !py-0.5 text-[12px]" onClick={() => {
              const w = { ...store.state.prefs.weights };
              if (/afternoon/i.test(l)) w.afternoon = 0;
              if (/morning/i.test(l)) w.morning = 0;
              if (/never before/i.test(l)) w.earliestHour = store.state.prefs.workStart;
              set({ weights: w, learned: prefs.learned.filter((x) => x !== l) });
            }}>Forget</button>
          </div>
        ))}
        <div className="text-[11.5px] muted mt-1">Ranking weights: morning {prefs.weights.morning}, afternoon {prefs.weights.afternoon}, clustering {prefs.weights.cluster}, protect focus {prefs.weights.protectFocus}</div>
      </section>

      <section>
        <h3 className="text-[12px] uppercase tracking-wide muted mb-2">Data on this device</h3>
        <div className="flex flex-wrap gap-2">
          <button className="btn" onClick={async () => {
            const cases = await loadFeedback();
            const blob = new Blob([cases.map((c) => JSON.stringify(c)).join('\n')], { type: 'application/jsonl' });
            const a = document.createElement('a');
            a.href = URL.createObjectURL(blob);
            a.download = 'feedback-cases.jsonl';
            a.click();
          }}>Export 👎 cases</button>
          <button className="btn btn-danger" onClick={async () => {
            if (!confirm('Wipe all local data (events, settings, API key, feedback)? This cannot be undone.')) return;
            signOutGoogle();
            await wipeAll();
            location.reload();
          }}>Wipe all local data</button>
        </div>
      </section>
    </Modal>
  );
}

export function ActivityModal({ onClose }: { onClose: () => void }) {
  const { changes, prefs } = useStore();
  const tz = prefs.timezone;
  return (
    <Modal title="Activity log" onClose={onClose}>
      <p className="text-[13px] muted mb-3">Everything the assistant changed, after you confirmed it. Each entry can be undone as a unit.</p>
      {changes.length === 0 && <div className="text-[13px] muted">No changes yet.</div>}
      <div className="flex flex-col gap-2">
        {[...changes].reverse().map((c) => (
          <div key={c.id} className="rounded-lg border hairline p-2.5 text-[13px]">
            <div className="flex items-center justify-between">
              <span className="font-medium">{c.label}</span>
              {c.undone ? <span className="chip text-[11px]">undone</span> : <button className="btn !py-0.5 text-[12px]" onClick={() => store.undo(c.id)}>Undo</button>}
            </div>
            <div className="muted text-[12px]">{new Date(c.at).toLocaleString()}</div>
            {c.ops.map((o, i) => (
              <div key={i} className="text-[12.5px]">
                {o.before && o.after ? `Moved ${o.after.title}: ${fmtDay(dateKey(o.before.start, tz))} ${fmtClock(o.before.start, tz)} → ${fmtDay(dateKey(o.after.start, tz))} ${fmtClock(o.after.start, tz)}`
                  : o.after ? `Created ${o.after.title}, ${fmtDay(dateKey(o.after.start, tz))} ${fmtClock(o.after.start, tz)}`
                    : `Deleted ${o.before!.title}`}
              </div>
            ))}
          </div>
        ))}
      </div>
    </Modal>
  );
}
