import { useMemo, useRef, useState } from 'react';
import { connectGoogle, store, useStore } from './state';
import { googleClientIdFor } from './lib/adapters/google';
import { WeekGrid } from './components/WeekGrid';
import { HealthStrip } from './components/HealthStrip';
import { AssistantPanel, msgId, type Msg } from './components/AssistantPanel';
import { ActivityModal, SettingsModal } from './components/Settings';
import { IconCalendar, IconChevron, IconHistory, IconPulse, IconSettings, IconSparkle } from './components/Icons';
import { addDaysKey, dateKey, fmtClock, fmtDay, fmtTime, weekStart } from './lib/time';
import { proposeFix } from './lib/calendar/tools';
import type { CalEvent, HealthFlag } from './lib/types';

function weekLabel(week: string) {
  const end = addDaysKey(week, 6);
  const fmt = (d: string, withYear = false) =>
    new Date(`${d}T12:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', ...(withYear ? { year: 'numeric' } : {}), timeZone: 'UTC' });
  return `${fmt(week)} – ${fmt(end, true)}`;
}

export default function App() {
  const state = useStore();
  const tz = state.prefs.timezone;
  const today = dateKey(new Date(), tz);
  const [week, setWeek] = useState(weekStart(today));
  const [messages, setMessages] = useState<Msg[]>([]);
  const [modal, setModal] = useState<'settings' | 'activity' | null>(null);
  const [selected, setSelected] = useState<CalEvent | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [connectError, setConnectError] = useState('');
  const healthRef = useRef<HTMLDivElement>(null);
  const weekRef = useRef<HTMLElement>(null);

  // Ghost-preview the most recent pending proposal on the grid.
  const preview = useMemo(() => {
    const pending = Object.values(state.proposals).filter((p) => p.status === 'pending');
    return pending[pending.length - 1];
  }, [state.proposals]);

  const post = (text: string, proposalId?: string) =>
    setMessages((m) => [...m, {
      id: msgId(), role: 'assistant', text,
      reply: { text, cards: proposalId ? [{ type: 'proposal', proposalId }] : [], scope: 'in_scope', engine: 'local', grounded: true },
    }]);

  const fix = (f: HealthFlag) => {
    const p = proposeFix(store, f);
    if (!p) post(`I couldn't find a good fix for “${f.text}” — there's no free slot that works.`);
    else post(`Suggested fix for **${f.text}**. Review it and confirm:`, p.id);
  };

  const isThisWeek = week === weekStart(today);
  const healthFrom = isThisWeek ? today : week;
  const activeChanges = state.changes.filter((c) => !c.undone).length;
  const focusAssistant = () => document.getElementById('assistant-input')?.focus();
  const needsReconnect = state.prefs.mode === 'live' && state.syncStatus.startsWith('Live — sync failed');
  const connectCalendar = async () => {
    setConnectError('');
    if (!googleClientIdFor(state.prefs.googleClientId)) {
      setModal('settings');
      return;
    }
    setConnecting(true);
    try { await connectGoogle(); }
    catch (error) { setConnectError(error instanceof Error ? error.message : 'Could not connect to Google Calendar.'); }
    finally { setConnecting(false); }
  };

  return (
    <div className="h-full lg:p-5">
      <div className="shell h-full flex gap-3 p-2 sm:p-3 lg:p-4">
        {/* Left rail */}
        <nav className="hidden lg:flex flex-col items-center gap-3 py-3 px-2 rounded-[28px] bg-[var(--tile-raised)] border hairline" style={{ boxShadow: 'var(--sh-raised)' }} aria-label="Main">
          <img src="./icon.svg" alt="Sora Calendy" className="w-9 h-9 mb-4" />
          <button className="btn icon-btn" aria-current="page" title="Week" onClick={() => weekRef.current?.scrollIntoView({ behavior: 'smooth' })}><IconCalendar /></button>
          <button className="btn icon-btn" title="Assistant" onClick={focusAssistant}><IconSparkle /></button>
          <button className="btn icon-btn" title="Week health" onClick={() => healthRef.current?.scrollIntoView({ behavior: 'smooth' })}><IconPulse /></button>
          <button className="btn icon-btn relative" title="Activity log" onClick={() => setModal('activity')}>
            <IconHistory />
            {activeChanges > 0 && <span className="absolute -top-1 -right-1 min-w-5 h-5 px-1 rounded-full bg-[var(--accent)] text-[var(--accent-ink)] text-[11px] grid place-items-center">{activeChanges}</span>}
          </button>
          <div className="flex-1" />
          <button className="btn icon-btn" title="Settings" onClick={() => setModal('settings')}><IconSettings /></button>
        </nav>

        <div className="flex-1 min-w-0 flex flex-col gap-3 min-h-0">
          {/* Top bar */}
          <header className="flex items-center gap-2 flex-wrap rounded-[28px] bg-[var(--tile)] px-2 py-2 sm:px-3">
            <img src="./icon.svg" alt="" className="w-8 h-8 lg:hidden" />
            <div className="flex items-center gap-1.5" role="tablist" aria-label="Views">
              <button className="btn !py-2 !px-4" role="tab" aria-selected="true" aria-current="page"><span className="inline-flex items-center gap-2"><IconCalendar className="w-4 h-4" />Week</span></button>
              <button className="btn !py-2 !px-4" role="tab" aria-selected="false" onClick={() => setModal('activity')}>
                <span className="inline-flex items-center gap-2"><IconHistory className="w-4 h-4" />Activity{activeChanges ? ` · ${activeChanges}` : ''}</span>
              </button>
              <button className="btn !py-2 !px-4 hidden sm:inline-flex lg:hidden" role="tab" aria-selected="false" onClick={() => setModal('settings')}>
                <span className="inline-flex items-center gap-2"><IconSettings className="w-4 h-4" />Settings</span>
              </button>
            </div>
            <div className="ml-auto flex items-center gap-2">
              <span className="chip !py-1.5 !px-3 text-[12.5px]" title={state.syncStatus}>
                <span className={`w-2 h-2 rounded-full ${state.prefs.mode === 'live' ? 'bg-[var(--ok)]' : 'bg-[var(--accent)]'}`} />
                {state.prefs.mode === 'live' ? 'Live: Google Calendar' : 'Sample week'}
              </span>
              {(state.prefs.mode === 'sample' || needsReconnect) && (
                <button className="btn btn-primary !py-1.5" disabled={connecting} onClick={connectCalendar}>
                  {connecting ? 'Connecting…' : needsReconnect ? 'Reconnect Google Calendar' : 'Connect Google Calendar'}
                </button>
              )}
              <button className="btn icon-btn sm:hidden" title="Settings" aria-label="Settings" onClick={() => setModal('settings')}><IconSettings /></button>
            </div>
            {connectError && <p className="basis-full text-[13px] text-[var(--bad)]" role="alert">{connectError}</p>}
          </header>

          <main className="flex-1 min-h-0 grid gap-3 grid-cols-1 lg:grid-cols-[minmax(0,1fr)_380px] xl:grid-cols-[minmax(0,1fr)_400px] overflow-y-auto lg:overflow-visible">
            <div className="lg:min-h-0 flex flex-col gap-3">
              {/* Week panel */}
              <section ref={weekRef} className="panel flex flex-col min-h-[520px] lg:min-h-0 lg:flex-1 overflow-hidden relative" aria-label="Week">
                <div className="flex items-center gap-2 flex-wrap px-4 sm:px-5 pt-4 pb-3">
                  <h1 className="text-[26px] sm:text-[32px] font-normal tracking-[-0.01em] leading-tight mr-auto">{isThisWeek ? 'This week' : 'Week of ' + fmtDay(week)}</h1>
                  <span className="chip !py-2 !px-3.5 text-[13px]"><IconCalendar className="w-4 h-4" />{weekLabel(week)}</span>
                  <button className="btn icon-btn !w-9 !h-9" aria-label="Previous week" onClick={() => setWeek(addDaysKey(week, -7))}><IconChevron dir="left" className="!w-4 !h-4" /></button>
                  <button className="btn icon-btn !w-9 !h-9" aria-label="Next week" onClick={() => setWeek(addDaysKey(week, 7))}><IconChevron className="!w-4 !h-4" /></button>
                  <button className="btn !py-2" disabled={isThisWeek} onClick={() => setWeek(weekStart(today))}>Today</button>
                </div>
                <div className="flex-1 min-h-0">
                  <WeekGrid weekStart={week} events={state.events} tz={tz} highlight={state.highlight} preview={preview} onSelect={setSelected} />
                </div>
                {selected && (
                  <div className="absolute bottom-4 left-4 right-4 md:left-auto md:w-80 card p-4 z-30" style={{ boxShadow: 'var(--sh-float)' }}>
                    <div className="flex justify-between gap-2">
                      <div className="font-semibold">{selected.title}</div>
                      <button className="muted" onClick={() => setSelected(null)} aria-label="Close details">✕</button>
                    </div>
                    <div className="text-[13px]">{selected.allDay ? 'All day' : `${fmtDay(dateKey(selected.start, tz))} · ${fmtClock(selected.start, tz)}–${fmtTime(selected.end, tz)}`}</div>
                    {selected.attendees.length > 0 && <div className="text-[12.5px] muted mt-1">With {selected.attendees.map((a) => a.name).join(', ')}</div>}
                    <div className="text-[12.5px] muted">{selected.organizerSelf ? 'You organise this' : `Organiser: ${selected.organizer ?? 'someone else'}`}{selected.optional ? ' · optional' : ''}</div>
                    {selected.description && <div className="text-[12.5px] mt-1.5 border-l-2 hairline pl-2 whitespace-pre-wrap break-words">{selected.description}</div>}
                    <div className="text-[11px] muted mt-1.5">Source: {selected.source}</div>
                  </div>
                )}
              </section>
              <div ref={healthRef}><HealthStrip from={healthFrom} onFix={fix} /></div>
            </div>
            <div className="min-h-[560px] lg:min-h-0">
              <AssistantPanel messages={messages} setMessages={setMessages} />
            </div>
          </main>
        </div>
      </div>

      {modal === 'settings' && <SettingsModal onClose={() => setModal(null)} />}
      {modal === 'activity' && <ActivityModal onClose={() => setModal(null)} />}
    </div>
  );
}
