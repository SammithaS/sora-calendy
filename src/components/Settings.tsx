import { useEffect, useState } from 'react';
import { store, useStore, reseedSample, connectGoogle, disconnectGoogle, useSampleMode, useGooglePushStatus } from '../state';
import { allowsLocalGoogleClientOverride, configuredWebGoogleClientId, isDesktopApp } from '../lib/adapters/google';
import { fmtDay, dateKey, fmtClock, tzAbbrev } from '../lib/time';
import { GoogleConnectionSettings } from './AdminSetup';
import { useAgentLog } from '../lib/agent-log';
import type { Prefs } from '../lib/types';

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

type SchedulingPrefs = Pick<Prefs, 'workStart' | 'workEnd' | 'meetingBudgetHours'>;
const HOURS = Array.from({ length: 24 }, (_, hour) => hour);
const hourLabel = (hour: number) => `${hour % 12 || 12}:00 ${hour < 12 ? 'AM' : 'PM'}`;

function SchedulingSettings({ prefs, onSave }: { prefs: SchedulingPrefs & { timezone: string }; onSave: (prefs: SchedulingPrefs) => void }) {
  const [start, setStart] = useState(prefs.workStart);
  const [end, setEnd] = useState(prefs.workEnd);
  const [budget, setBudget] = useState(String(prefs.meetingBudgetHours));
  const [saved, setSaved] = useState(false);
  const hours = Number(budget);
  const valid = end > start && budget.trim() !== '' && Number.isFinite(hours) && hours >= 0;
  const changed = start !== prefs.workStart || end !== prefs.workEnd || hours !== prefs.meetingBudgetHours;

  return (
    <section className="mb-4" aria-labelledby="scheduling-settings">
      <h3 id="scheduling-settings" className="text-[12px] uppercase tracking-wide muted mb-2">Scheduling</h3>
      <form className="tile p-3" onChange={() => setSaved(false)} onSubmit={(event) => {
        event.preventDefault();
        if (!valid || !changed) return;
        onSave({ workStart: start, workEnd: end, meetingBudgetHours: hours });
        setSaved(true);
      }}>
        <p className="text-[13px] font-medium mb-2">Working hours <span className="muted font-normal">· {tzAbbrev(prefs.timezone)}</span></p>
        <div className="grid grid-cols-2 gap-2">
          <Row label="Start time">
            <select value={start} onChange={(event) => setStart(Number(event.target.value))}>
              {HOURS.slice(0, -1).map((hour) => <option key={hour} value={hour}>{hourLabel(hour)}</option>)}
            </select>
          </Row>
          <Row label="End time">
            <select value={end} onChange={(event) => setEnd(Number(event.target.value))}>
              {HOURS.slice(1).map((hour) => <option key={hour} value={hour}>{hourLabel(hour)}</option>)}
            </select>
          </Row>
        </div>
        {end <= start && <p role="alert" className="text-[12px] text-[var(--bad)] mb-3">End time must be after start time.</p>}
        <Row label="Weekly meeting budget (hours)">
          <input type="number" min="0" step="any" required value={budget} onChange={(event) => setBudget(event.target.value)} />
        </Row>
        <div className="flex flex-wrap items-center gap-2">
          <button className="btn btn-primary" disabled={!valid || !changed}>Save scheduling preferences</button>
          {saved && <span role="status" className="text-[12px] text-[var(--ok)]">Saved</span>}
        </div>
      </form>
    </section>
  );
}

export function SettingsModal({ onClose }: { onClose: () => void }) {
  const { prefs, syncStatus } = useStore();
  const { aiModel } = useStore();
  const [err, setErr] = useState('');
  const [connecting, setConnecting] = useState(false);
  const appClientId = configuredWebGoogleClientId();
  const localClientSetup = allowsLocalGoogleClientOverride();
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
  const userConnection = (
    <div className="mb-3">
      {!localClientSetup && <p className="text-[12.5px] muted mb-2">Sign in with the Google account whose calendar you want to connect.</p>}
      <button className="btn btn-primary" disabled={connecting} onClick={async () => {
        setErr('');
        setConnecting(true);
        try { await connectGoogle(); } catch (e) { setErr((e as Error).message); }
        finally { setConnecting(false); }
      }}>{connecting ? 'Connecting…' : prefs.mode === 'live' ? 'Switch Google account' : 'Connect Google Calendar'}</button>
      {prefs.mode === 'live' && <button className="btn ml-2" disabled={connecting} onClick={async () => {
        setErr('');
        setConnecting(true);
        try { await disconnectGoogle(); }
        catch (error) { setErr(error instanceof Error ? error.message : 'Could not disconnect Google Calendar.'); }
        finally { setConnecting(false); }
      }}>Disconnect Google</button>}
      {err && <div role="alert" className="text-[var(--bad)] text-[13px] mt-2">{err}</div>}
      {prefs.mode === 'live' && syncStatus && <div className="text-[12.5px] muted mt-2">{syncStatus}</div>}
    </div>
  );

  return (
    <Modal title="Settings" onClose={onClose}>
      <SchedulingSettings prefs={prefs} onSave={set} />
      <section className="mb-4">
        <h3 className="text-[12px] uppercase tracking-wide muted mb-2">AI engine</h3>
        <div className="tile px-3 py-2.5 flex items-center gap-2 text-[13px]" role="status">
          <span className={`w-2 h-2 rounded-full ${aiModel ? 'bg-[var(--ok)]' : 'bg-[var(--muted)]'}`} />
          {aiModel
            ? <span><span className="font-medium">Gemini · {aiModel}</span> <span className="muted">(key kept on the server)</span></span>
            : <span><span className="font-medium">Offline engine</span> <span className="muted">— Gemini isn’t set up on the server</span></span>}
        </div>
      </section>

      <section className="mb-4">
        <h3 className="text-[12px] uppercase tracking-wide muted mb-2">Calendar</h3>
        {localClientSetup && <Row label={appClientId ? 'Google OAuth client override (optional)' : 'Google OAuth client ID'} hint={isDesktopApp()
          ? 'A "Desktop app" OAuth client from your Google Cloud project (Testing mode, with yourself as a test user). Sign-in opens in your browser.'
          : appClientId ? 'Leave blank to use the OAuth client configured for this app.'
          : undefined}>
          <input value={prefs.googleClientId} onChange={(e) => set({ googleClientId: e.target.value.trim() })} placeholder={appClientId ? 'Use the app’s Google OAuth client' : 'xxxx.apps.googleusercontent.com'} />
        </Row>}
        {isDesktopApp() && (
          <Row label="Google OAuth client secret" hint="From the same Desktop app client. Google treats desktop secrets as non-confidential; it is stored only on this computer.">
            <input type="password" value={prefs.googleClientSecret} onChange={(e) => set({ googleClientSecret: e.target.value.trim() })} placeholder="GOCSPX-…" autoComplete="off" />
          </Row>
        )}
        {localClientSetup ? userConnection : <GoogleConnectionSettings>{userConnection}</GoogleConnectionSettings>}
        <div className="tile rounded-md my-3 px-2.5 py-2 text-[12.5px]">
          <div className="font-medium">Google Calendar webhook</div>
          <div className="muted" role="status">{prefs.mode === 'sample' && !webhookUrl && location.protocol !== 'https:' ? 'Requires a deployed HTTPS endpoint' : push.message}</div>
          <input className="mt-1 w-full" aria-label="Webhook URL" readOnly
            value={webhookUrl ?? ''} placeholder="Configured webhook URL appears here" />
        </div>
        <div className="flex flex-wrap gap-2">
          <button className={`btn ${prefs.mode === 'sample' ? 'btn-primary' : ''}`} onClick={() => useSampleMode()}>Sample week</button>
          {prefs.mode === 'sample' && <button className="btn" onClick={() => reseedSample()}>Reset sample week</button>}
        </div>
      </section>
    </Modal>
  );
}

export function ActivityModal({ onClose }: { onClose: () => void }) {
  const { changes, prefs } = useStore();
  const [showCalls, setShowCalls] = useState(false);
  const tz = prefs.timezone;
  return (
    <Modal title="Activity log" onClose={onClose}>
      <div className="flex gap-2 mb-3" role="group" aria-label="Activity views">
        <button type="button" className={`btn ${showCalls ? '' : 'btn-primary'}`} aria-pressed={!showCalls} onClick={() => setShowCalls(false)}>Calendar changes</button>
        <button type="button" className={`btn ${showCalls ? 'btn-primary' : ''}`} aria-pressed={showCalls} onClick={() => setShowCalls(true)}>Agent logs</button>
      </div>
      {showCalls ? <AgentCalls timezone={tz} /> : <>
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
      </>}
    </Modal>
  );
}

function AgentCalls({ timezone }: { timezone: string }) {
  const entries = useAgentLog();
  const timestamp = new Intl.DateTimeFormat(undefined, {
    timeZone: timezone, month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit',
  });
  return (
    <section aria-label="Agent logs">
      <p className="text-[13px] muted mb-3">Most recent 100 calls in this tab.</p>
      {entries.length === 0 && <p className="text-[13px] muted">No calls yet.</p>}
      <ol className="flex flex-col gap-2">
        {entries.map((entry) => (
          <li key={entry.id} className="rounded-lg border hairline p-2.5 text-[13px]">
            <div className="flex flex-wrap items-center justify-between gap-1">
              <span className="font-medium">{entry.operation}</span>
              <span className={entry.outcome === 'Failed' ? 'text-[var(--bad)]' : 'muted'}>{entry.outcome}</span>
            </div>
            <div className="text-[12px] muted">
              {entry.source}{entry.turn ? ` · Request ${entry.turn}` : ''} ·{' '}
              <time dateTime={new Date(entry.startedAt).toISOString()}>{timestamp.format(entry.startedAt)}</time>
              {entry.finishedAt !== undefined && ` · ${entry.finishedAt - entry.startedAt} ms`}
            </div>
          </li>
        ))}
      </ol>
    </section>
  );
}
