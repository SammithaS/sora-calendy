import { useState } from 'react';
import type { Card, Field } from '../lib/ai/reply';
import type { Proposal } from '../lib/types';
import { store, syncCalendarWeek, useStore } from '../state';
import { dateKey, fmtClock, fmtDay, fmtTime, tzAbbrev } from '../lib/time';
import { fmtHM } from '../lib/calendar/tools';
import { parseGuestEmails } from '../lib/calendar/guest-emails';
import { meetingBudgetWeeks, MeetingBudgetConfirmation } from '../lib/calendar/meeting-hours';

const TAG_STYLE: Record<Field['tag'], string> = {
  stated: 'border-[var(--ok)] text-[var(--ok)]',
  inferred: 'border-[var(--warn)] text-[var(--warn)]',
  default: 'muted',
};

export function InterpretationCard({ card }: { card: Extract<Card, { type: 'interpretation' }> }) {
  return (
    <div className="card p-2.5 text-[13px]">
      <div className="text-[11px] uppercase tracking-wide muted mb-1.5">I understood · {card.intent}</div>
      <div className="flex flex-wrap gap-1.5">
        {card.fields.map((f) => (
          <span key={f.label} className="chip" title={`${f.label}: ${f.tag}`}>
            <span className="muted">{f.label}</span>
            <span className="font-medium">{f.value}</span>
            <span className={`text-[10px] px-1 rounded border ${TAG_STYLE[f.tag]}`}>{f.tag}</span>
          </span>
        ))}
      </div>
    </div>
  );
}

function when(iso: string, tz: string) {
  return `${fmtDay(dateKey(iso, tz))} · ${fmtClock(iso, tz)}`;
}

export function SlotsCard({ card, onPick }: { card: Extract<Card, { type: 'slots' }>; onPick: (slotIndex: number) => void }) {
  const { prefs } = useStore();
  const tz = prefs.timezone;
  const [picked, setPicked] = useState<number | null>(null);
  return (
    <div className="card p-2.5">
      {card.conflicts.length > 0 && (
        <div className="mb-2 rounded-md bg-[var(--bad-soft)] text-[var(--bad)] px-2 py-1.5 text-[13px]">
          Conflict: {card.conflicts.map((c) => `${c.title} ${fmtClock(c.start, tz)}–${fmtTime(c.end, tz)}`).join(', ')}
        </div>
      )}
      <div className="text-[11px] uppercase tracking-wide muted mb-1.5">{card.note ?? `${card.durationMin}-min slots, ranked`} · {tzAbbrev(tz)}</div>
      <div className="flex flex-col gap-1.5">
        {card.slots.map((s, i) => (
          <button
            key={s.start}
            disabled={picked !== null}
            onClick={() => { setPicked(i); onPick(i); }}
            className={`text-left rounded-md border px-2.5 py-2 transition ${picked === i ? 'border-[var(--ok)] bg-[var(--ok-soft)]' : 'hairline bg-[var(--tile)] hover:border-[var(--accent)]'} disabled:cursor-default`}
          >
            <div className="flex items-baseline justify-between gap-2">
              <span className="font-semibold">{when(s.start, tz)}–{fmtTime(s.end, tz)}</span>
              {i === 0 && <span className="chip text-[10px] border-[var(--accent)] text-[var(--accent)]">best</span>}
            </div>
            <div className="text-[12.5px] muted">{s.reason}</div>
            {s.ripple && <div className="text-[12px] mt-0.5 text-[var(--warn)]">↯ {s.ripple}</div>}
            {s.attendeeTimes && s.attendeeTimes.length > 0 && (
              <div className="flex flex-wrap gap-1 mt-1">
                {s.attendeeTimes.map((a) => (
                  <span key={a.name} className={`chip text-[11px] ${a.inHours ? 'border-[var(--ok)] text-[var(--ok)]' : 'border-[var(--bad)] text-[var(--bad)]'}`}>
                    {a.name.split(' ')[0]}: {a.local}{a.inHours ? '' : ' · outside hours'}
                  </span>
                ))}
              </div>
            )}
          </button>
        ))}
      </div>
      {picked === null && card.slots.length > 0 && <div className="text-[11px] muted mt-1.5">Picking a slot shows a preview first — nothing is booked yet.</div>}
    </div>
  );
}

export function ProposalCard({ id }: { id: string }) {
  const { proposals, prefs, changes } = useStore();
  const p: Proposal | undefined = proposals[id];
  const tz = prefs.timezone;
  const [checked, setChecked] = useState<boolean[]>(() => p?.items.map(() => true) ?? []);
  const [busy, setBusy] = useState(false);
  const [guestList, setGuestList] = useState('');
  const [budgetPrompt, setBudgetPrompt] = useState<MeetingBudgetConfirmation | null>(null);
  const [applyError, setApplyError] = useState('');
  const { emails, invalid } = parseGuestEmails(guestList);
  if (!p) return null;
  const multi = p.items.length > 1;
  const sel = p.items.map((_, i) => i).filter((i) => checked[i]);
  const isDelete = p.items.length === 1 && p.items[0].kind === 'delete';
  const canInvite = !multi && p.items[0].kind === 'create' && p.items[0].after?.kind !== 'focus';
  const change = changes.find((c) => c.id === p.changeId);
  const r = p.ripple;

  const apply = async (budgetApproval?: string) => {
    setBusy(true);
    setApplyError('');
    try {
      if (prefs.mode === 'live' && !budgetApproval) {
        const weeks = meetingBudgetWeeks(sel.map((i) => p.items[i]), tz);
        await Promise.all(weeks.map(syncCalendarWeek));
      }
      await store.applyProposal(p.id, multi ? sel : undefined, canInvite ? guestList : '', budgetApproval);
      setBudgetPrompt(null);
    } catch (error) {
      if (error instanceof MeetingBudgetConfirmation) setBudgetPrompt(error);
      else setApplyError(error instanceof Error ? error.message : 'Couldn’t confirm the calendar change.');
    } finally { setBusy(false); }
  };

  return (
    <div className={`card p-3 ${p.status === 'applied' ? 'border-[var(--ok)]' : p.status === 'failed' ? 'border-[var(--bad)]' : 'hairline'}`}>
      <div className="flex items-center justify-between mb-1.5">
        <div className="text-[11px] uppercase tracking-wide muted">{multi ? `Calendar diff · ${p.items.length} changes` : 'Preview'} · {tzAbbrev(tz)}</div>
        <StatusPill status={p.status} />
      </div>
      {p.fromEventContent && (
        <div className="mb-2 rounded-md bg-[var(--warn-soft)] text-[var(--warn)] px-2 py-1.5 text-[12.5px]">
          ⚠ This proposal came after reading text inside an invite, not just your request. Check it carefully.
        </div>
      )}
      <div className="flex flex-col gap-1.5">
        {p.items.map((it, i) => {
          const ev = it.after ?? it.before!;
          return (
            <label key={i} className={`flex gap-2 rounded-[14px] tile px-2.5 py-2 ${multi ? 'cursor-pointer' : ''} ${multi && !checked[i] ? 'opacity-50' : ''}`}>
              {multi && p.status === 'pending' && (
                <input type="checkbox" className="mt-1" disabled={busy} checked={!!checked[i]} onChange={(e) => {
                  setBudgetPrompt(null);
                  setChecked((c) => c.map((v, j) => (j === i ? e.target.checked : v)));
                }} />
              )}
              <div className="flex-1 min-w-0">
                <div className="font-semibold truncate">
                  <span className={`text-[10px] uppercase mr-1.5 px-1 rounded ${it.kind === 'delete' ? 'bg-[var(--bad-soft)] text-[var(--bad)]' : it.kind === 'move' ? 'bg-[var(--accent-soft)] text-[var(--accent)]' : 'bg-[var(--ok-soft)] text-[var(--ok)]'}`}>{it.kind}</span>
                  {ev.title}
                </div>
                {it.kind === 'move' && it.before && it.after && (
                  <div className="text-[13px] grid grid-cols-[auto_1fr] gap-x-2">
                    <span className="muted">was</span><span className="line-through muted">{when(it.before.start, tz)}–{fmtTime(it.before.end, tz)}</span>
                    <span className="muted">new</span><span className="font-medium">{when(it.after.start, tz)}–{fmtTime(it.after.end, tz)}</span>
                  </div>
                )}
                {it.kind === 'create' && it.after && (
                  <div className="text-[13px]">{when(it.after.start, tz)}–{fmtTime(it.after.end, tz)} · {fmtHM((new Date(it.after.end).getTime() - new Date(it.after.start).getTime()) / 60000)}</div>
                )}
                {it.kind === 'delete' && it.before && <div className="text-[13px]">{when(it.before.start, tz)}–{fmtTime(it.before.end, tz)}</div>}
                {it.conflicts.length > 0 && (
                  <div className="text-[12.5px] text-[var(--bad)]">Overlaps {it.conflicts.map((c) => `${c.title} (${fmtClock(c.start, tz)})`).join(', ')}</div>
                )}
                {it.warnings.filter((w) => !w.startsWith('Delete “')).map((w) => (
                  <div key={w} className="text-[12.5px] text-[var(--warn)]">{w}</div>
                ))}
              </div>
            </label>
          );
        })}
      </div>

      {canInvite && p.status === 'pending' && (
        <label className="mt-2 flex flex-col gap-1 text-[13px]">
          <span className="font-medium">Guest emails (optional)</span>
          <input value={guestList} onChange={(event) => { setBudgetPrompt(null); setGuestList(event.target.value); }}
            placeholder="alex@example.com, sam@example.com" type="text" autoComplete="off" spellCheck={false}
            disabled={busy} aria-invalid={invalid.length > 0} />
          <span className={invalid.length ? 'text-[var(--bad)]' : 'muted'}>
            {invalid.length ? `Check these addresses: ${invalid.join(', ')}` :
              prefs.mode === 'live' ? 'Separate addresses with commas. Google Calendar sends invites when you confirm.' : 'Separate addresses with commas. Sample mode sends no invitations.'}
          </span>
        </label>
      )}
      {canInvite && p.status === 'applied' && change?.ops[0]?.notifyGuests && (
        <div className="mt-2 text-[13px] muted">Invited {emails.join(', ')}</div>
      )}

      {r && (r.messages.length > 0 || r.budget) && (
        <div className="mt-2 rounded-md bg-[color-mix(in_srgb,var(--line)_35%,transparent)] px-2 py-1.5 text-[12.5px]">
          <div className="text-[11px] uppercase tracking-wide muted mb-0.5">Ripple effects</div>
          {r.messages.length === 0 && <div className="muted">No knock-on effects on the rest of your day.</div>}
          {r.messages.map((m) => <div key={m}>↯ {m}</div>)}
          {r.budget && (
            <div className="mt-1.5">
              <div className="flex justify-between text-[11.5px] muted"><span>Meeting budget</span><span>{round1(r.budget.after)} / {r.budget.limit} h that week</span></div>
              <div className="h-1.5 rounded-full bg-[var(--line)] overflow-hidden mt-0.5">
                <div className={`h-full ${r.budget.over ? 'bg-[var(--bad)]' : 'bg-[var(--ok)]'}`} style={{ width: `${r.budget.after > 0 ? Math.min(100, (r.budget.after / r.budget.limit) * 100) : 0}%` }} />
              </div>
              {r.budget.over && r.budget.tradeoffs.length > 0 && (
                <div className="mt-1">Trade-off ideas: {r.budget.tradeoffs.join(', or ')}?</div>
              )}
            </div>
          )}
          {r.attendeeTimes && r.attendeeTimes.length > 0 && (
            <div className="flex flex-wrap gap-1 mt-1.5">
              {r.attendeeTimes.map((a) => (
                <span key={a.name} className={`chip text-[11px] ${a.inHours ? 'border-[var(--ok)] text-[var(--ok)]' : 'border-[var(--bad)] text-[var(--bad)]'}`}>{a.name.split(' ')[0]}: {a.local}</span>
              ))}
            </div>
          )}
        </div>
      )}

      {p.status === 'pending' && applyError && <p className="mt-2 text-[13px] text-[var(--bad)]" role="alert">{applyError}</p>}
      {p.status === 'pending' && budgetPrompt && (
        <div className="mt-2.5 rounded-md bg-[var(--warn-soft)] p-2.5 text-[13px]">
          <div role="status">
            <p className="font-medium">This is over your meeting budget. Add {multi ? 'the selected meetings' : 'this meeting'} anyway?</p>
            {budgetPrompt.weeks.map(({ monday, hours, limit }) => (
              <p key={monday} className="mt-1">Week of {fmtDay(monday)} · {hours} hours with these changes · {limit} hour budget</p>
            ))}
          </div>
          <div className="mt-2 flex flex-wrap gap-2">
            <button className="btn btn-primary" disabled={busy} onClick={() => void apply(budgetPrompt.approval)}>
              {busy ? 'Applying…' : canInvite && prefs.mode === 'live' && emails.length ? 'Add anyway & send invites' : 'Add anyway'}
            </button>
            <button className="btn" disabled={busy} onClick={() => { setBudgetPrompt(null); setApplyError(''); }}>Go back</button>
          </div>
        </div>
      )}
      {p.status === 'pending' && !budgetPrompt && (
        <div className="flex gap-2 mt-2.5">
          <button className={`btn ${isDelete ? 'btn-danger' : 'btn-primary'}`} disabled={busy || (multi && sel.length === 0) || invalid.length > 0} onClick={() => void apply()}>
            {busy ? 'Applying…' : isDelete ? `Delete “${p.items[0].before!.title}, ${fmtDay(dateKey(p.items[0].before!.start, tz)).split(' ')[0]} ${fmtClock(p.items[0].before!.start, tz)}”` : multi ? `Apply ${sel.length} of ${p.items.length}` : canInvite && prefs.mode === 'live' && emails.length ? 'Confirm & send invites' : 'Confirm'}
          </button>
          <button className="btn" disabled={busy} onClick={() => store.updateProposal(p.id, { status: 'dismissed' })}>Dismiss</button>
        </div>
      )}
      {p.status === 'applied' && change && !change.undone && (
        <div className="flex items-center gap-2 mt-2 text-[13px]">
          <span className="text-[var(--ok)]">Applied {change.ops.length > 1 ? `${change.ops.length} changes as one` : ''} ✓</span>
          <button className="btn !py-1" onClick={() => store.undo(change.id)}>Undo</button>
        </div>
      )}
      {p.status === 'failed' && <div className="mt-2 text-[13px] text-[var(--bad)]">Not applied — {p.error} Your calendar was left unchanged.</div>}
    </div>
  );
}

const round1 = (n: number) => Math.round(n * 10) / 10;

function StatusPill({ status }: { status: Proposal['status'] }) {
  const map: Record<Proposal['status'], [string, string]> = {
    pending: ['awaiting confirmation', 'muted'],
    applied: ['applied', 'text-[var(--ok)] border-[var(--ok)]'],
    failed: ['failed', 'text-[var(--bad)] border-[var(--bad)]'],
    undone: ['undone', 'muted'],
    dismissed: ['dismissed', 'muted'],
  };
  const [label, cls] = map[status];
  return <span className={`chip text-[10.5px] ${cls}`}>{label}</span>;
}

export function ClarifyCard({ card, onSend }: { card: Extract<Card, { type: 'clarify' }>; onSend: (label: string, send: string) => void }) {
  const [done, setDone] = useState(false);
  return (
    <div className="flex flex-wrap gap-1.5">
      {card.options.map((o) => (
        <button key={o.label} disabled={done} className="btn !py-1 !px-2.5 text-[13px]" onClick={() => { setDone(true); onSend(o.label, o.send); }}>{o.label}</button>
      ))}
    </div>
  );
}

export function DraftCard({ card }: { card: Extract<Card, { type: 'draft' }> }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="card p-2.5">
      <div className="text-[11px] uppercase tracking-wide muted mb-1">{card.title} · draft, not sent</div>
      <textarea readOnly className="w-full text-[13px] h-32" value={card.body} />
      <button className="btn !py-1 mt-1" onClick={() => { navigator.clipboard?.writeText(card.body); setCopied(true); }}>{copied ? 'Copied' : 'Copy'}</button>
    </div>
  );
}
