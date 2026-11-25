import { useEffect, useMemo, useRef, useState } from 'react';
import type { CalEvent, Proposal } from '../lib/types';
import { addDaysKey, dateKey, fmtClock, fmtTime, minutesOfDay, fmtDay, tzAbbrev } from '../lib/time';
import { IconGlobe, IconPeople, IconPlus, IconStar, IconTarget } from './Icons';

const START_H = 8;
const END_H = 20;
const PX = 56; // pixels per hour
const COLS = '52px repeat(7, minmax(0, 1fr))';

interface Props {
  weekStart: string;
  events: CalEvent[];
  tz: string;
  highlight: string[];
  preview?: Proposal;
  onSelect: (e: CalEvent) => void;
}

type Placed = { e: CalEvent; col: number; cols: number; ghost?: boolean; old?: boolean };

/** Event colour and icon by kind: focus, optional, external, else a normal meeting. */
function kindOf(e: CalEvent) {
  if (e.kind === 'focus') return { cls: 'ev ev-focus', Icon: IconTarget };
  if (e.optional) return { cls: 'ev ev-optional', Icon: IconStar };
  if (e.external) return { cls: 'ev ev-external', Icon: IconGlobe };
  return { cls: 'ev', Icon: IconPeople };
}

function layout(evs: { e: CalEvent; ghost?: boolean; old?: boolean }[]): Placed[] {
  const sorted = [...evs].sort((a, b) => a.e.start.localeCompare(b.e.start) || b.e.end.localeCompare(a.e.end));
  const out: Placed[] = [];
  let cluster: Placed[] = [];
  let clusterEnd = '';
  const flush = () => {
    const cols = Math.max(1, ...cluster.map((p) => p.col + 1));
    cluster.forEach((p) => (p.cols = cols));
    out.push(...cluster);
    cluster = [];
  };
  for (const x of sorted) {
    if (cluster.length && x.e.start >= clusterEnd) { flush(); clusterEnd = ''; }
    const used = new Set(cluster.filter((p) => p.e.end > x.e.start).map((p) => p.col));
    let col = 0;
    while (used.has(col)) col++;
    cluster.push({ ...x, col, cols: 1 });
    if (x.e.end > clusterEnd) clusterEnd = x.e.end;
  }
  flush();
  return out;
}

export function WeekGrid({ weekStart, events, tz, highlight, preview, onSelect }: Props) {
  const [now, setNow] = useState(new Date());
  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), 60_000);
    return () => clearInterval(t);
  }, []);
  const scroller = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (scroller.current) scroller.current.scrollTop = PX * 1; // start around 9 am
  }, []);

  const days = useMemo(() => Array.from({ length: 7 }, (_, i) => addDaysKey(weekStart, i)), [weekStart]);
  const today = dateKey(now, tz);

  const byDay = useMemo(() => {
    const ghostIds = new Set<string>();
    const ghosts: CalEvent[] = [];
    if (preview && preview.status === 'pending') {
      for (const it of preview.items) {
        if (it.eventId) ghostIds.add(it.eventId);
        if (it.after) ghosts.push({ ...it.after, id: `ghost-${it.after.id}` });
      }
    }
    const map = new Map<string, { e: CalEvent; ghost?: boolean; old?: boolean }[]>();
    const push = (e: CalEvent, f: { ghost?: boolean; old?: boolean } = {}) => {
      const d = dateKey(e.start, tz);
      if (!map.has(d)) map.set(d, []);
      map.get(d)!.push({ e, ...f });
    };
    for (const e of events) if (!e.allDay && e.status !== 'cancelled') push(e, ghostIds.has(e.id) ? { old: true } : {});
    for (const g of ghosts) push(g, { ghost: true });
    return map;
  }, [events, preview, tz]);

  const allDay = events.filter((e) => e.allDay && e.status !== 'cancelled' && e.allDay.start <= days[6] && e.allDay.end > days[0]);
  const hours = Array.from({ length: END_H - START_H }, (_, i) => START_H + i);

  return (
    <div className="h-full overflow-x-auto scroll-thin">
    <div className="flex flex-col min-h-0 h-full min-w-[620px] px-2 sm:px-3 pb-3">
      {/* Day chips */}
      <div className="grid gap-1 pb-2" style={{ gridTemplateColumns: COLS }}>
        <div className="text-[11px] muted self-end pb-1 pl-1">{tzAbbrev(tz)}</div>
        {days.map((d, i) => {
          const [wd, dn] = fmtDay(d).split(' ');
          const isToday = d === today;
          const weekend = i >= 5;
          const cls = isToday
            ? 'bg-[var(--accent)] text-[var(--accent-ink)] shadow-[0_6px_14px_rgba(47,107,234,.35)]'
            : weekend ? 'bg-[color-mix(in_srgb,var(--muted)_16%,var(--tile))]' : 'bg-[var(--tile-raised)] border hairline';
          return (
            <div key={d} aria-current={isToday ? 'date' : undefined} className={`rounded-[14px] py-1.5 text-center leading-tight ${cls}`}
              style={isToday || weekend ? undefined : { boxShadow: 'var(--sh-raised)' }}>
              <div className={`text-[11.5px] ${isToday ? '' : 'muted'}`}>{wd}</div>
              <div className="text-[15px] font-medium">{dn}</div>
            </div>
          );
        })}
      </div>

      {allDay.length > 0 && (
        <div className="grid gap-1 pb-2 max-h-32 overflow-auto" style={{ gridTemplateColumns: COLS }}>
          <div className="text-[11px] muted pt-1 pl-1">All day</div>
          {days.map((day) => (
            <div key={day} className="min-w-0 flex flex-col gap-1">
              {allDay.filter((e) => e.allDay && e.allDay.start <= day && day < e.allDay.end).map((e) => (
                <button key={e.id} onClick={() => onSelect(e)} title={e.title} className={`${kindOf(e).cls} block w-full truncate rounded-[10px] px-2 py-0.5 text-left text-xs`}>{e.title}</button>
              ))}
            </div>
          ))}
        </div>
      )}

      <div ref={scroller} className="flex-1 overflow-y-auto scroll-thin">
        <div className="grid gap-1 relative" style={{ gridTemplateColumns: COLS, height: PX * (END_H - START_H) }}>
          <div className="relative">
            {hours.map((h) => (
              <div key={h} className="absolute right-2 text-[11px] muted" style={{ top: (h - START_H) * PX + 4 }}>
                {h === 12 ? '12 pm' : h > 12 ? `${h - 12} pm` : `${h} am`}
              </div>
            ))}
          </div>
          {days.map((d, di) => {
            const placed = layout(byDay.get(d) ?? []);
            const weekend = di >= 5;
            return (
              <div key={d} className="relative">
                {hours.map((h) => (
                  <div key={h} className={`absolute left-0 right-0 rounded-[12px] ${weekend ? 'hatch' : 'tile'}`} style={{ top: (h - START_H) * PX + 2, height: PX - 4 }} />
                ))}
                {d === today && (() => {
                  const m = minutesOfDay(now, tz);
                  if (m < START_H * 60 || m > END_H * 60) return null;
                  return (
                    <div className="absolute -left-1 right-0 z-30 pointer-events-none flex items-center" style={{ top: ((m - START_H * 60) / 60) * PX - 5 }} aria-hidden="true">
                      <div className="w-2.5 h-2.5 rounded-full bg-[var(--accent)] shrink-0" />
                      <div className="flex-1 border-t-2 border-dashed border-[var(--accent)]" />
                    </div>
                  );
                })()}
                {placed.map(({ e, col, cols, ghost, old }) => {
                  const s = Math.max(minutesOfDay(e.start, tz), START_H * 60);
                  const en = Math.min(minutesOfDay(e.end, tz) || 24 * 60, END_H * 60);
                  if (en <= START_H * 60 || s >= END_H * 60) return null;
                  const top = ((s - START_H * 60) / 60) * PX;
                  const h = Math.max(((en - s) / 60) * PX - 3, 18);
                  const k = kindOf(e);
                  const roomy = h >= 46 && cols === 1;
                  const Icon = ghost ? IconPlus : k.Icon;
                  const badge = ghost ? 'Pending' : !e.organizerSelf && roomy ? 'Not organiser' : null;
                  return (
                    <button
                      key={e.id}
                      onClick={() => !ghost && onSelect(e)}
                      title={`${ghost ? 'Pending: ' : ''}${e.title}\n${fmtClock(e.start, tz)}–${fmtTime(e.end, tz)}`}
                      className={`absolute rounded-[12px] text-left overflow-hidden text-[12px] leading-tight flex items-start gap-1.5 ${roomy ? 'px-2 py-1.5' : 'px-1.5 py-0.5'} ${ghost ? 'ev-ghost z-20' : k.cls} ${old ? 'ev-old' : ''} ${highlight.includes(e.id) ? 'ev-hl z-10' : ''}`}
                      style={{ top: top + 1, height: h, left: `calc(${(col / cols) * 100}% + 2px)`, width: `calc(${100 / cols}% - 4px)` }}
                    >
                      {roomy && <span className="ev-icon shrink-0 w-6 h-6 rounded-full hidden xl:grid place-items-center"><Icon className="w-3.5 h-3.5" /></span>}
                      <span className="min-w-0 flex-1">
                        <span className="ev-title block font-medium truncate">{e.title}</span>
                        {h > 30 && <span className="ev-meta block truncate text-[11px]">{fmtClock(e.start, tz)}–{fmtTime(e.end, tz)}</span>}
                      </span>
                      {badge && h > 30 && <span className={`ev-badge absolute bottom-1 right-1 ${ghost ? '' : 'hidden 2xl:inline'}`}>• {badge}</span>}
                    </button>
                  );
                })}
              </div>
            );
          })}
        </div>
      </div>
    </div>
    </div>
  );
}
