// Orchestrator: scope check → engine (Gemini or local) → grounded reply.
import type { Content } from '@google/genai';
import type { Store } from '../store';
import { classifyScopeLocal, MIXED_DECLINE, OUT_OF_SCOPE_REPLY, type ScopeResult } from './scope';
import { runLocal, type Session } from './local';
import type { GeminiAgent } from './gemini';
import type { AssistantReply, Card } from './reply';
import { GoogleAdapter, googleClientIdFor, googleMeetToken } from '../adapters/google';
import { fetchMeetTranscript, MeetConsentRequired } from '../adapters/meet';
import { fmtDay, dateKey, fmtTime, addDaysKey } from '../time';
import { findEvents } from '../calendar/tools';
import { resolveDate } from './resolve';
import { logCall, newAgentTurn } from '../agent-log';

function transcriptRequest(text: string): string | undefined {
  const request = text.trim().replace(/^(?:(?:can|could) you\s+)?(?:please\s+)?/i, '');
  const explicit = /^(?:(?:fetch|pull|get(?:\s+me)?|show(?:\s+me)?|find|summari[sz]e|recap)\s+(?:the\s+)?)?transcript\b\s*(?:(?:of|for|from)\s+)?(.*)$/i.exec(request);
  if (explicit) return explicit[1].replace(/\s+and\s+summari[sz]e(?:\s+it)?[.!?]*$/i, '').trim();
  const recap = /^(?:summari[sz]e|recap)\s+(.+)$/i.exec(request);
  if (recap && !/^(?:(?:my|the)\s+)?(?:calendar|schedule|week|day)\b/i.test(recap[1])) return recap[1];
}

function transcriptReply(text: string, cards: Card[] = [], usedGemini = false): AssistantReply {
  return { text, cards, scope: 'in_scope', engine: usedGemini ? 'gemini' : 'local', grounded: false, transcript: true };
}

export class Assistant {
  session: Session = {};
  private history: Content[] = [];
  private agent?: GeminiAgent;
  private agentKey = '';
  private awaitingTranscriptTitle = false;
  private calendarEpoch = 0;

  constructor(
    private store: Store,
    private localGemini?: { model: string; baseUrl: string },
    private prepareCalendar?: (now: Date, trace: number) => Promise<void>,
    private verifyCalendar?: () => Promise<void>,
  ) {}

  resetCalendar() {
    this.calendarEpoch++;
    this.history = [];
    this.session = {};
    this.awaitingTranscriptTitle = false;
  }

  private assertCalendar(epoch: number) {
    if (epoch !== this.calendarEpoch) throw new Error('The connected calendar changed. Ask again.');
  }

  /** Use Gemini through this site's server route (which holds the key), or turn it off with undefined. */
  setServerGemini(cfg?: { model: string; baseUrl: string }) {
    this.localGemini = cfg;
    this.agent = undefined;
    this.agentKey = '';
  }

  /** Load the Gemini SDK only when Gemini is configured. */
  private async gemini(): Promise<GeminiAgent | undefined> {
    const { geminiApiKey, geminiModel } = this.store.state.prefs;
    const local = !geminiApiKey ? this.localGemini : undefined;
    if (!geminiApiKey && !local) return undefined;
    const model = local?.model ?? geminiModel;
    const key = `${geminiApiKey}|${model}|${local?.baseUrl ?? ''}`;
    if (!this.agent || this.agentKey !== key) {
      const { GeminiAgent } = await import('./gemini');
      this.agent = new GeminiAgent(geminiApiKey || 'local-server', model, local?.baseUrl);
      this.agentKey = key;
    }
    return this.agent;
  }

  async scope(text: string, trace?: number): Promise<ScopeResult> {
    const local = classifyScopeLocal(text);
    // Hard rules win: instruction-override attempts never reach the model.
    if (local.reason === 'instruction-override attempt') return local;
    const g = await this.gemini();
    if (!g) return local;
    try {
      return await g.classify(text, trace);
    } catch {
      return local;
    }
  }

  async handle(text: string, now = new Date()): Promise<AssistantReply> {
    const epoch = this.calendarEpoch;
    await this.verifyCalendar?.();
    this.assertCalendar(epoch);
    const trace = newAgentTurn();
    const meeting = transcriptRequest(text);
    const followUp = this.awaitingTranscriptTitle;
    this.awaitingTranscriptTitle = false;
    if (classifyScopeLocal(text).reason !== 'instruction-override attempt') {
      if (meeting !== undefined) return this.matchTranscriptMeeting(meeting, now, trace);
      if (followUp && text.trim() && !/^(?:never mind|cancel|what|when|schedule|book|move|delete|find|clear|block)\b/i.test(text.trim())) {
        return this.matchTranscriptMeeting(text.trim(), now, trace);
      }
    }
    const s = await this.scope(text, trace);
    this.assertCalendar(epoch);
    if (s.label === 'out_of_scope') {
      return { text: OUT_OF_SCOPE_REPLY, cards: [], scope: s.label, engine: 'local', grounded: true };
    }
    const calendarText = s.label === 'mixed' && s.calendarPart ? s.calendarPart : text;
    try {
      await this.prepareCalendar?.(now, trace);
      this.assertCalendar(epoch);
    } catch {
      return { text: 'I couldn’t refresh your Google Calendar. Try again in a moment.', cards: [], scope: s.label, engine: 'local', grounded: false };
    }
    let r: AssistantReply;
    const g = await this.gemini();
    if (g) {
      try {
        r = await g.run(this.store, this.history, calendarText, now, trace, () => this.assertCalendar(epoch));
      } catch (err) {
        const limited = (err as Error)?.name === 'RateLimitError' || /AI limit reached/.test(String((err as Error)?.message));
        return {
          text: '',
          error: limited ? 'Gemini is busy or has reached its quota. Try again later or choose a different model in Settings.' : 'Gemini could not answer. Check the connection, API key and model in Settings.',
          cards: [], scope: s.label, engine: 'gemini', grounded: false,
        };
      }
    } else {
      r = await logCall('Local assistant', 'Handle calendar request', async () => runLocal(this.store, calendarText, now, this.session), trace);
    }
    await this.verifyCalendar?.();
    this.assertCalendar(epoch);
    r.scope = s.label;
    if (s.label === 'mixed') r.text = `${r.text}\n\n*${MIXED_DECLINE}*`;
    this.history.push({ role: 'user', parts: [{ text: calendarText }] }, { role: 'model', parts: [{ text: r.text }] });
    this.history = this.history.slice(-12);
    return r;
  }

  private async matchTranscriptMeeting(query: string, now: Date, trace: number): Promise<AssistantReply> {
    const epoch = this.calendarEpoch;
    if (!(this.store.adapter instanceof GoogleAdapter)) return transcriptReply('Connect Google Calendar in Settings to summarize a Google Meet transcript.');
    if (!query) {
      this.awaitingTranscriptTitle = true;
      return transcriptReply('Which meeting should I summarize? Include the meeting title and date if it repeats.');
    }
    const tz = this.store.tz;
    let title = query.replace(/[.!?]+$/, '').trim();
    let date: string | undefined;
    const dateSuffix = /\s+(?:(?:on|from)\s+(.+)|(yesterday|today|\d{4}-\d{2}-\d{2}))$/i.exec(title);
    if (dateSuffix) {
      const raw = dateSuffix[1] ?? dateSuffix[2];
      const previousDay = addDaysKey(dateKey(now, tz), -1);
      date = /^yesterday$/i.test(raw) ? previousDay : resolveDate(raw, now, tz)?.date;
      if (date && /^\d{1,2}(?:st|nd|rd|th)?\s+[a-z]+$|^[a-z]+\s+\d{1,2}$/i.test(raw) && date > dateKey(now, tz)) {
        date = `${Number(date.slice(0, 4)) - 1}-${date.slice(5)}`;
      }
      if (date) title = title.slice(0, dateSuffix.index);
    }
    title = title.replace(/^the\s+/i, '').replace(/^["“]|["”]$/g, '').trim();
    try {
      await this.prepareCalendar?.(now, trace);
      this.assertCalendar(epoch);
    } catch {
      return transcriptReply('I couldn’t refresh your Google Calendar to find that meeting. Try again in a moment.');
    }
    const eligible = this.store.active().filter((event) => event.remoteId && (!date || dateKey(event.start, tz) === date));
    const exact = eligible.filter((event) => event.title.toLowerCase() === title.toLowerCase());
    const searchTitle = title.replace(/^(?:my\s+)?meeting\s+(?:with|called|named)\s+/i, '');
    const matches = exact.length ? exact : findEvents(this.store, searchTitle, { from: now.toISOString() })
      .filter((event) => eligible.includes(event));
    const completed = matches.filter((event) => event.end <= now.toISOString());
    const candidates = completed.length ? completed : matches;
    if (!candidates.length) return transcriptReply('I couldn’t find that meeting in your synced Google Calendar. Try its exact title and date.');
    if (candidates.length === 1) return this.summarizeMeeting(candidates[0].id, false, now, trace);
    return transcriptReply('Which occurrence should I summarize?', [{
      type: 'transcript-pick', events: candidates.sort((a, b) => b.start.localeCompare(a.start)).slice(0, 8).map((event) => ({
        id: event.id, label: `${event.title} · ${fmtDay(dateKey(event.start, tz))} at ${fmtTime(event.start, tz)}`,
      })),
    }]);
  }

  async summarizeMeeting(eventId: string, authorize = false, now = new Date(), trace = newAgentTurn()): Promise<AssistantReply> {
    const adapter = this.store.adapter;
    const event = this.store.getEvent(eventId);
    if (!(adapter instanceof GoogleAdapter) || !event?.remoteId || event.status === 'cancelled') {
      return transcriptReply('This meeting is no longer available in your connected Google Calendar.');
    }
    if (event.end > now.toISOString()) return transcriptReply('This meeting is still scheduled or in progress. Try again after it ends.');
    const { googleClientId: override, googleClientSecret, geminiApiKey } = this.store.state.prefs;
    const googleClientId = googleClientIdFor(override);
    if (!geminiApiKey && !this.localGemini) return transcriptReply('Gemini isn’t set up on the server yet, so meeting transcripts can’t be summarized. Ask the admin to add GEMINI_API_KEY in Vercel.');
    try {
      // Request interactive consent directly from the button click before network lookups.
      const approved = authorize ? await googleMeetToken(googleClientId, googleClientSecret, true) : undefined;
      await this.verifyCalendar?.();
      if (this.store.adapter !== adapter) return transcriptReply('The connected calendar changed. Ask for the transcript again.');
      const code = await logCall('Google Calendar', 'events.get', () => adapter.meetingCode(event.remoteId!), trace);
      const token = approved ?? await googleMeetToken(googleClientId, googleClientSecret);
      const transcript = await logCall('Google Meet', 'Fetch transcript', () => fetchMeetTranscript({ code, start: event.start, end: event.end }, token), trace);
      await this.verifyCalendar?.();
      if (this.store.adapter !== adapter) return transcriptReply('The connected calendar changed. Ask for the transcript again.');
      const agent = await this.gemini();
      if (this.store.adapter !== adapter) return transcriptReply('The connected calendar changed. Ask for the transcript again.');
      if (!agent) return transcriptReply('Gemini isn’t set up on the server yet, so meeting transcripts can’t be summarized. Ask the admin to add GEMINI_API_KEY in Vercel.');
      let summary: string;
      try { summary = await agent.summarizeTranscript(transcript.text, trace); }
      catch { return transcriptReply('Gemini could not summarize the transcript. Try again later.'); }
      await this.verifyCalendar?.();
      if (this.store.adapter !== adapter) return transcriptReply('The connected calendar changed. Ask for the transcript again.');
      return transcriptReply(summary, [{ type: 'transcript-summary', title: event.title, sourceLinks: transcript.sourceLinks }], true);
    } catch (error) {
      if (error instanceof MeetConsentRequired) {
        return transcriptReply('Authorize Google Meet to fetch this transcript and send it to Gemini for summarization.', [
          { type: 'meet-consent', eventId: event.id, title: event.title },
        ]);
      }
      return transcriptReply(error instanceof Error ? error.message : 'Could not retrieve this Google Meet transcript.');
    }
  }
}
