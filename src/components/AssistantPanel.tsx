import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { AssistantReply, Card } from '../lib/ai/reply';
import { assistant, store, useStore } from '../state';
import { ClarifyCard, DraftCard, InterpretationCard, ProposalCard, SlotsCard } from './Cards';
import { learnFromPick, proposeCreate, proposeMove } from '../lib/calendar/tools';
import { dateKey, fmtClock, fmtDay, fmtTime } from '../lib/time';
import { saveFeedback } from '../lib/persistence';
import { IconSend, IconSparkle } from './Icons';

export interface Msg {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  reply?: AssistantReply;
  pending?: boolean;
}

let n = 0;
export const msgId = () => `m${++n}`;

const MAX_INPUT = 300;

const SUGGESTIONS = [
  { label: "Today's brief", prompt: "What's on my calendar today?" },
  { label: 'Book a launch review', prompt: 'Schedule a 30-minute launch review tomorrow at 2' },
  { label: 'Clear Friday afternoon', prompt: 'Clear my Friday afternoon' },
  { label: 'Move my 1:1', prompt: 'Push my 1:1 with Priya to Friday morning' },
  { label: 'Find a free hour', prompt: 'When am I free for an hour this week?' },
  { label: 'Protect focus time', prompt: 'Block 2 hours of focus time each day' },
  { label: 'Time with Alex (London)', prompt: 'Find a 30 min slot with Alex next week' },
];

/** Tiny, safe markdown: **bold**, *italic*, "- " bullets, "> " quotes. */
function Md({ text }: { text: string }) {
  const inline = (s: string, k: number): ReactNode[] =>
    s.split(/(\*\*[^*]+\*\*|\*[^*]+\*)/g).map((part, i) =>
      part.startsWith('**') ? <strong key={`${k}-${i}`}>{part.slice(2, -2)}</strong>
        : part.startsWith('*') && part.length > 2 ? <em key={`${k}-${i}`}>{part.slice(1, -1)}</em>
          : part);
  const blocks: ReactNode[] = [];
  let list: ReactNode[] = [];
  const flush = () => { if (list.length) { blocks.push(<ul key={`u${blocks.length}`}>{list}</ul>); list = []; } };
  text.split('\n').forEach((line, i) => {
    if (/^[-*] /.test(line)) list.push(<li key={i}>{inline(line.slice(2), i)}</li>);
    else {
      flush();
      if (line.startsWith('> ')) blocks.push(<blockquote key={i}>{line.slice(2)}</blockquote>);
      else if (line.trim()) blocks.push(<p key={i}>{inline(line, i)}</p>);
    }
  });
  flush();
  return <div className="md">{blocks}</div>;
}

function BriefCard({ card }: { card: Extract<Card, { type: 'brief' }> }) {
  const { prefs } = useStore();
  const tz = prefs.timezone;
  const b = card.brief;
  return (
    <div className="card p-3 text-[13px]">
      <div className="text-[11px] uppercase tracking-wide muted mb-1">{fmtDay(b.date)} · {b.meetingCount} meetings</div>
      {b.events.map((e) => <div key={e.id}>{fmtClock(e.start, tz)}–{fmtTime(e.end, tz)} {e.title}</div>)}
      {card.changes.map((c) => <div key={c.text} className="text-[var(--warn)]">Changed: {c.text}</div>)}
    </div>
  );
}

export function AssistantPanel({ messages, setMessages }: { messages: Msg[]; setMessages: (f: (m: Msg[]) => Msg[]) => void }) {
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const { aiModel } = useStore();
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => { end.current?.scrollIntoView({ behavior: 'smooth', block: 'end' }); }, [messages]);

  const send = async (text: string, shown = text, resolve?: () => Promise<AssistantReply>) => {
    if (!text.trim() || busy) return;
    const uid = msgId();
    const aid = msgId();
    setMessages((m) => [...m, { id: uid, role: 'user', text: shown }, { id: aid, role: 'assistant', text: '', pending: true }]);
    setInput('');
    setBusy(true);
    try {
      const adapter = store.adapter;
      const r = await (resolve ? resolve() : assistant.handle(text, new Date()));
      if (store.adapter !== adapter) return;
      setMessages((m) => m.map((x) => (x.id === aid ? { ...x, text: r.text, reply: r, pending: false } : x)));
      if (store.state.prefs.mode === 'live' && r.cards.some((card) => card.type === 'brief')) store.markSeen();
    } catch (err) {
      setMessages((m) => m.map((x) => (x.id === aid ? { ...x, text: `Something went wrong: ${(err as Error).message}`, pending: false } : x)));
    } finally {
      setBusy(false);
    }
  };

  const pickSlot = (card: Extract<Card, { type: 'slots' }>, i: number) => {
    const slot = card.slots[i];
    const tz = store.tz;
    learnFromPick(store, slot, card.slots);
    const p = card.mode === 'move' && card.eventId
      ? proposeMove(store, card.eventId, slot.start, slot.end)
      : proposeCreate(store, { title: card.title, start: slot.start, end: slot.end, attendees: card.attendees });
    const r: AssistantReply = {
      text: `Preview for **${card.title}** on ${fmtDay(dateKey(slot.start, tz))} at ${fmtTime(slot.start, tz)}. Nothing changes until you confirm.`,
      cards: [{ type: 'proposal', proposalId: p.id }], scope: 'in_scope', engine: 'local', grounded: true,
    };
    setMessages((m) => [...m, { id: msgId(), role: 'assistant', text: r.text, reply: r }]);
  };

  const thumbsDown = async (m: Msg, idx: number) => {
    const req = [...messages.slice(0, idx)].reverse().find((x) => x.role === 'user');
    if (store.state.prefs.mode !== 'live') {
      await saveFeedback({ at: new Date().toISOString(), request: req?.text ?? '', reply: m.text, scope: m.reply?.scope ?? '', engine: m.reply?.engine ?? '' });
    }
    setMessages((ms) => ms.map((x) => (x.id === m.id ? { ...x, reply: x.reply ? { ...x.reply, facts: ['__feedback'] } : x.reply } : x)));
  };

  return (
    <section className="panel flex flex-col min-h-0 h-full overflow-hidden" aria-labelledby="sora-chat-title">
      <div className="px-4 sm:px-6 py-4 flex flex-wrap items-center justify-between gap-2 border-b hairline">
        <h1 id="sora-chat-title" className="text-xl sm:text-2xl font-semibold tracking-tight">Sora Calendly AI</h1>
        <span className="chip text-[11px] max-w-full" title="Which engine answers your requests">
          <IconSparkle className="w-3.5 h-3.5" />{aiModel ? `Gemini · ${aiModel}` : 'Offline engine'}
        </span>
      </div>
      <div className="flex-1 w-full max-w-3xl self-center overflow-y-auto scroll-thin px-4 sm:px-6 py-4 flex flex-col gap-4">
        {messages.length === 0 && (
          <div className="flex flex-col items-center text-center my-auto py-5">
            <div className="orb" aria-hidden="true" />
            <h2 className="mt-7 text-2xl sm:text-3xl lg:text-4xl leading-tight font-medium tracking-tight">What can I help with today?</h2>
            <div className="flex flex-wrap justify-center gap-2 mt-5 max-w-[34rem]">
              {SUGGESTIONS.map((s) => (
                <button key={s.label} className="btn !py-1.5 !px-3 text-[12.5px]" title={s.prompt} onClick={() => send(s.prompt)}>{s.label}</button>
              ))}
            </div>
          </div>
        )}
        {messages.map((m, idx) => (
          <div key={m.id} className={m.role === 'user' ? 'self-end max-w-[85%] break-words' : 'self-stretch min-w-0 break-words'}>
            {m.role === 'user' ? (
              <div className="rounded-[20px] rounded-br-md bg-[var(--accent)] text-[var(--accent-ink)] px-3.5 py-2">{m.text}</div>
            ) : m.pending ? (
              <div className="muted text-[13px] animate-pulse">Checking your calendar…</div>
            ) : (
              <div className="flex flex-col gap-2">
                {m.reply?.error && <div className="rounded-md bg-[var(--warn-soft)] text-[var(--warn)] px-2 py-1 text-[12.5px]">{m.reply.error}</div>}
                {m.reply?.cards.filter((c) => c.type === 'interpretation').map((c, i) => <InterpretationCard key={i} card={c as never} />)}
                <Md text={m.text} />
                {m.reply?.cards.map((c, i) => {
                  if (c.type === 'proposal') return <ProposalCard key={i} id={c.proposalId} />;
                  if (c.type === 'slots') return <SlotsCard key={i} card={c} onPick={(si) => pickSlot(c, si)} />;
                  if (c.type === 'clarify') return <ClarifyCard key={i} card={c} onSend={(label, s) => send(s, label)} />;
                  if (c.type === 'draft') return <DraftCard key={i} card={c} />;
                  if (c.type === 'transcript-pick') return (
                    <div key={i} className="flex flex-wrap gap-2">
                      {c.events.map((event) => (
                        <button key={event.id} className="btn" disabled={busy}
                          onClick={() => send(event.label, event.label, () => assistant.summarizeMeeting(event.id))}>
                          {event.label}
                        </button>
                      ))}
                    </div>
                  );
                  if (c.type === 'meet-consent') return (
                    <button key={i} className="btn btn-primary self-start" disabled={busy}
                      onClick={() => send(c.title, 'Authorize Google Meet', () => assistant.summarizeMeeting(c.eventId, true))}>
                      Authorize Google Meet
                    </button>
                  );
                  if (c.type === 'transcript-summary') return (
                    <div key={i} className="flex flex-wrap items-center gap-2 text-[12px] muted">
                      <span>Gemini summary · {c.title}</span>
                      {c.sourceLinks.map((link, index) => (
                        <a key={link} className="underline" href={link} target="_blank" rel="noopener noreferrer">
                          {c.sourceLinks.length === 1 ? 'Open transcript in Google Docs' : `Open transcript ${index + 1}`}
                        </a>
                      ))}
                    </div>
                  );
                  if (c.type === 'brief' && m.reply?.engine === 'gemini') return <BriefCard key={i} card={c} />;
                  return null;
                })}
                {m.reply && !m.reply.error && !m.reply.transcript && (
                  <div className="flex items-center gap-2 text-[11px] muted">
                    <span title="Every time and count was checked against your calendar">{m.reply.grounded ? '✓ checked against calendar' : '⚠ model reply failed the check — showing plain data'}</span>
                    <span>· {m.reply.engine === 'gemini' ? 'Gemini' : 'offline'}</span>
                    {m.reply.scope !== 'in_scope' && <span>· {m.reply.scope.replace(/_/g, ' ')}</span>}
                    <button className="ml-auto hover:text-[var(--ink)]" title="Save this case (on this device) for the eval set" onClick={() => thumbsDown(m, idx)}>
                      {m.reply.facts?.[0] === '__feedback' ? 'saved for evals' : '👎'}
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>
        ))}
        <div ref={end} />
      </div>
      <div className="w-full max-w-3xl self-center px-3 sm:px-6 pb-4">
        <form className="card p-3" onSubmit={(e) => { e.preventDefault(); send(input); }}>
          <input
            id="assistant-input"
            className="w-full !border-0 !bg-transparent !p-1 !shadow-none !outline-none text-[14px]"
            placeholder="Ask Sora about your calendar"
            value={input}
            maxLength={MAX_INPUT}
            onChange={(e) => setInput(e.target.value)}
            disabled={busy}
            aria-label="Message the assistant"
          />
          <div className="flex items-center gap-2 mt-2">
            <span className="chip text-[11.5px] muted">{busy ? 'Checking your calendar…' : 'Preview before any change'}</span>
            <span className="ml-auto text-[11.5px] muted tabular-nums" aria-live="polite">{input.length}/{MAX_INPUT}</span>
            <button className="btn btn-primary icon-btn !w-9 !h-9" disabled={busy || !input.trim()} aria-label="Send"><IconSend className="!w-4 !h-4" /></button>
          </div>
        </form>
      </div>
    </section>
  );
}
