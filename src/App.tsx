import { useMemo, useRef, useState } from 'react';
import { connectGoogle, store, syncCalendarWeek, useStore } from './state';
import { googleClientIdFor } from './lib/adapters/google';
import { WeekGrid } from './components/WeekGrid';
import { HealthStrip } from './components/HealthStrip';
import { AssistantPanel, msgId, type Msg } from './components/AssistantPanel';
import { ActivityModal, SettingsModal } from './components/Settings';
import { IconCalendar, IconChevron, IconHistory, IconSettings, IconSparkle } from './components/Icons';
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
  const { calendarEpoch } = useStore();
  return <Workspace key={calendarEpoch} />;
}

function Workspace() {
  const state = useStore();
  const tz = state.prefs.timezone;
  const today = dateKey(new Date(), tz);
  const currentWeek = weekStart(today);
  const [selectedWeek, setSelectedWeek] = useState<string | null>(null);
  const week = selectedWeek && selectedWeek > currentWeek ? selectedWeek : currentWeek;
  const [weekRequest, setWeekRequest] = useState<{ week: string; error?: string } | null>(null);
  const weekRequestId = useRef(0);
  const [messages, setMessages] = useState<Msg[]>([]);
  const [modal, setModal] = useState<'settings' | 'activity' | null>(null);
  const [selected, setSelected] = useState<CalEvent | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [connectError, setConnectError] = useState('');
  const [calendarVisible, setCalendarVisible] = useState(true);
  const chatRef = useRef<HTMLDivElement>(null);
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
    chatRef.current?.scrollIntoView({ block: 'start' });
  };

  const isThisWeek = week === currentWeek;
  const navigateWeek = (monday: string) => {
    if (monday < currentWeek) return;
    setSelectedWeek(monday === currentWeek ? null : monday);
    setSelected(null);
    const requestId = ++weekRequestId.current;
    if (state.prefs.mode !== 'live') {
      setWeekRequest(null);
      return;
    }
    setWeekRequest({ week: monday });
    void syncCalendarWeek(monday).then(
      () => { if (weekRequestId.current === requestId) setWeekRequest(null); },
      () => {
        if (weekRequestId.current === requestId) {
          setWeekRequest({ week: monday, error: 'Couldn’t refresh this week from Google Calendar.' });
        }
      },
    );
  };
  const activeChanges = state.changes.filter((c) => !c.undone).length;
  const focusAssistant = () => {
    const input = document.getElementById('assistant-input');
    chatRef.current?.scrollIntoView({ block: 'start' });
    input?.focus({ preventScroll: true });
  };
  const openCalendar = () => {
    setCalendarVisible(true);
    requestAnimationFrame(() => {
      weekRef.current?.scrollIntoView({ block: 'start' });
      weekRef.current?.focus({ preventScroll: true });
    });
  };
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
    <div className="h-dvh">
      <div className="h-full flex gap-3 bg-[var(--shell)] p-2 sm:p-3 lg:p-4">
        <div className="flex-1 min-w-0 flex flex-col gap-3 min-h-0">
          {/* Top bar */}
          <header className="flex items-center gap-2 flex-wrap rounded-[28px] bg-[var(--tile)] px-2 py-2 sm:px-3">
            <img src="./icon.svg" alt="" className="w-8 h-8 shrink-0" />
            <nav className="flex items-center gap-1 sm:gap-1.5" aria-label="Workspace">
              <button className="btn inline-flex items-center gap-1.5 !px-2.5 sm:!px-4" aria-current="page" onClick={focusAssistant}>
                <IconSparkle className="w-4 h-4" />Chat
              </button>
              <button className="btn inline-flex items-center gap-1.5 !px-2.5 sm:!px-4" aria-expanded={calendarVisible} aria-controls={calendarVisible ? 'calendar-pane' : undefined} onClick={openCalendar}>
                <IconCalendar className="w-4 h-4" />Calendar
              </button>
              <button className="btn icon-btn !w-9 !h-9 relative" aria-label={activeChanges ? `Activity log, ${activeChanges} changes` : 'Activity log'} title="Activity log" onClick={() => setModal('activity')}>
                <IconHistory className="!w-4 !h-4" />
                {activeChanges > 0 && <span className="absolute -top-1 -right-1 min-w-4 h-4 px-1 rounded-full bg-[var(--accent)] text-[var(--accent-ink)] text-[10px] grid place-items-center">{activeChanges}</span>}
              </button>
              <button className="btn icon-btn !w-9 !h-9" aria-label="Settings" title="Settings" onClick={() => setModal('settings')}>
                <IconSettings className="!w-4 !h-4" />
              </button>
            </nav>
            <div className="sm:ml-auto flex items-center flex-wrap gap-2">
              <span className="chip !py-1.5 !px-3 text-[12.5px]" title={state.syncStatus}>
                <span className={`w-2 h-2 rounded-full ${state.prefs.mode === 'live' ? 'bg-[var(--ok)]' : 'bg-[var(--accent)]'}`} />
                {state.prefs.mode === 'live' ? 'Live: Google Calendar' : 'Sample week'}
              </span>
              {(state.prefs.mode === 'sample' || needsReconnect) && (
                <button className="btn btn-primary !py-1.5" disabled={connecting} onClick={connectCalendar}>
                  {connecting ? 'Connecting…' : needsReconnect ? 'Reconnect Google Calendar' : 'Connect Google Calendar'}
                </button>
              )}
            </div>
            {(connectError || state.googleAuthError) && <p className="basis-full text-[13px] text-[var(--bad)]" role="alert">{connectError || state.googleAuthError}</p>}
          </header>

          <main className="flex-1 min-h-0 min-w-0 flex flex-col gap-3 overflow-y-auto scroll-thin">
            <div ref={chatRef} className="h-full min-h-0 min-w-0 shrink-0">
              <AssistantPanel messages={messages} setMessages={setMessages} />
            </div>
            {calendarVisible && <aside id="calendar-pane" className="min-w-0 shrink-0 flex flex-col gap-3" aria-label="Calendar workspace">
              {/* Week panel */}
              <section ref={weekRef} tabIndex={-1} className="panel flex flex-col h-[clamp(450px,76dvh,820px)] overflow-hidden relative" aria-label="Calendar">
                <div className="flex items-start justify-between gap-2 px-4 pt-4 pb-3">
                  <div className="min-w-0">
                    <h2 className="text-lg font-medium leading-tight">{isThisWeek ? 'This week' : 'Week of ' + fmtDay(week)}</h2>
                    <p className="text-[12px] muted mt-0.5">{weekLabel(week)}</p>
                  </div>
                  <div className="flex items-center gap-1">
                    <button className="btn icon-btn !w-7 !h-7" aria-label="Previous week" disabled={isThisWeek} onClick={() => navigateWeek(addDaysKey(week, -7))}><IconChevron dir="left" className="!w-3.5 !h-3.5" /></button>
                    <button className="btn icon-btn !w-7 !h-7" aria-label="Next week" onClick={() => navigateWeek(addDaysKey(week, 7))}><IconChevron className="!w-3.5 !h-3.5" /></button>
                    {!isThisWeek && <button className="btn !py-1 !px-2 text-xs" onClick={() => navigateWeek(currentWeek)}>Today</button>}
                    <button className="btn icon-btn !w-7 !h-7" aria-label="Hide calendar" title="Hide calendar" onClick={() => { setCalendarVisible(false); focusAssistant(); }}>×</button>
                  </div>
                </div>
                {state.prefs.mode === 'live' && weekRequest?.week === week && (
                  <div className="flex flex-wrap items-center gap-2 px-4 pb-2 text-xs muted" role="status">
                    {weekRequest.error ?? 'Loading events from Google Calendar…'}
                    {weekRequest.error && <button className="btn !py-0.5" onClick={() => navigateWeek(week)}>Retry</button>}
                  </div>
                )}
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
              <HealthStrip from={week} onFix={fix} />
            </aside>}
          </main>
        </div>
      </div>

      {modal === 'settings' && <SettingsModal onClose={() => setModal(null)} />}
      {modal === 'activity' && <ActivityModal onClose={() => setModal(null)} />}
    </div>
  );
}
