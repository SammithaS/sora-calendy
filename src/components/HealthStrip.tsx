import { useMemo } from 'react';
import type { HealthFlag } from '../lib/types';
import { useStore, store } from '../state';
import { weekHealth, weekMeetingHours } from '../lib/calendar/tools';
import { fmtDay } from '../lib/time';

/** Week health as a row of cards: budget meter first, then each flag with a one-click Fix. */
export function HealthStrip({ from, onFix }: { from: string; onFix: (f: HealthFlag) => void }) {
  const state = useStore();
  const h = useMemo(() => weekHealth(store, from, 7), [state.events, from, state.prefs]); // eslint-disable-line react-hooks/exhaustive-deps
  const hours = useMemo(() => weekMeetingHours(store.active(), from, state.prefs), [state.events, from, state.prefs]); // eslint-disable-line react-hooks/exhaustive-deps
  const limit = state.prefs.meetingBudgetHours;
  const over = hours > limit;
  const pct = limit === 0 ? (over ? 100 : 0) : Math.min(100, (hours / limit) * 100);
  const firstWarn = h.flags.findIndex((f) => f.severity === 'warn');

  return (
    <section className="panel p-3 sm:p-4" aria-label="Week health">
      <div className="flex items-center justify-between mb-3 px-1">
        <h2 className="text-[19px] font-medium">Week health</h2>
        <span className="text-[12.5px] muted">{h.flags.length ? `${h.flags.length} to look at` : 'All good'}</span>
      </div>
      <div className="flex gap-3 overflow-x-auto scroll-thin pb-1">
        <div className="card shrink-0 w-52 p-3.5">
          <div className="text-[12px] muted">Meeting budget</div>
          <div className="mt-1 text-[24px] leading-none font-medium">
            <span className={over ? 'text-[var(--bad)]' : ''}>{Math.round(hours * 10) / 10}</span>
            <span className="text-[14px] muted font-normal"> / {limit} h</span>
          </div>
          <div className="h-1.5 rounded-full bg-[var(--line)] mt-3 overflow-hidden">
            <div className={`h-full rounded-full ${over ? 'bg-[var(--bad)]' : pct > 85 ? 'bg-[#e0a800]' : 'bg-[var(--ok)]'}`} style={{ width: `${pct}%` }} />
          </div>
          <div className="text-[11.5px] muted mt-1.5">{over ? 'Over budget this week' : `${Math.round((limit - hours) * 10) / 10} h left this week`}</div>
        </div>
        {h.flags.length === 0 && <div className="tile flex-1 grid place-items-center text-[13px] muted p-4">No overlaps, overload or missing focus time spotted.</div>}
        {h.flags.map((f, i) => {
          const hero = i === firstWarn;
          const [day, ...rest] = f.text.split(': ');
          return (
            <div key={f.id} className={`shrink-0 w-64 p-3.5 flex flex-col gap-2 ${hero ? 'rounded-[18px] text-[#2b2300]' : 'card'}`}
              style={hero ? { background: 'var(--ev-optional)', boxShadow: '0 10px 24px rgba(180,140,0,.25)' } : undefined}>
              <div className="flex items-start justify-between gap-2">
                <div className="font-medium leading-snug">{rest.join(': ') || f.text}</div>
                <span className={`chip !text-[10.5px] shrink-0 ${hero ? '!bg-white/85 !border-transparent !text-[#2b2300]' : ''}`}>• {f.severity === 'warn' ? 'Needs a fix' : 'Suggestion'}</span>
              </div>
              <div className="flex items-center gap-2 mt-auto">
                <span className={`chip ${hero ? '!bg-white/60 !border-transparent !text-[#2b2300]' : ''}`}>{fmtDay(f.date) || day}</span>
                <button className={`btn !py-1 !px-3 ml-auto text-[12.5px] ${hero ? '!bg-white !border-transparent !text-[#2b2300]' : ''}`} onClick={() => onFix(f)}>Fix</button>
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}
