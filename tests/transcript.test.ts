import { afterEach, expect, it, vi } from 'vitest';
import { GoogleAdapter } from '../src/lib/adapters/google';
import { fetchMeetTranscript, meetCode } from '../src/lib/adapters/meet';
import { Assistant } from '../src/lib/ai/assistant';
import { DEFAULT_PREFS, Store } from '../src/lib/store';
import type { CalEvent } from '../src/lib/types';

const meeting = { code: 'abc-defg-hij', start: '2026-11-23T10:00:00Z', end: '2026-11-23T10:30:00Z' };
const conferenceName = 'conferenceRecords/current';
const source = 'https://docs.google.com/document/d/example/edit';

function meetResponses() {
  return vi.fn(async (input: string | URL | Request) => {
    const url = new URL(String(input));
    if (url.pathname === '/v2/conferenceRecords') {
      expect(url.searchParams.get('filter')).toContain('space.meeting_code = "abc-defg-hij"');
      return Response.json({ conferenceRecords: [
        { name: 'conferenceRecords/before', startTime: '2026-11-23T09:30:00Z', endTime: '2026-11-23T09:55:00Z' },
        { name: conferenceName, startTime: meeting.start, endTime: meeting.end },
      ] });
    }
    if (url.pathname === `/v2/${conferenceName}/transcripts`) {
      return Response.json({ transcripts: [
        { name: `${conferenceName}/transcripts/final`, state: 'FILE_GENERATED', docsDestination: { exportUri: source } },
      ] });
    }
    expect(url.pathname).toBe(`/v2/${conferenceName}/transcripts/final/entries`);
    return url.searchParams.has('pageToken')
      ? Response.json({ transcriptEntries: [{ participant: 'private-id', text: 'Asha will send the draft.' }] })
      : Response.json({ transcriptEntries: [{ participant: 'private-id', text: 'We approved the draft.' }], nextPageToken: 'next' });
  });
}

afterEach(() => vi.unstubAllGlobals());

it('uses the scheduled Meet occurrence, reads every page, and keeps the Docs source', async () => {
  const fetch = meetResponses();
  expect(meetCode('https://meet.google.com/abc-defg-hij?authuser=1')).toBe(meeting.code);
  expect(meetCode('https://meet.google.com.example.org/abc-defg-hij')).toBeNull();
  await expect(fetchMeetTranscript(meeting, 'meet-token', fetch)).resolves.toEqual({
    text: 'Speaker 1: We approved the draft.\nSpeaker 1: Asha will send the draft.',
    sourceLinks: [source],
  });
  expect(fetch).toHaveBeenCalledTimes(4);
});

it('disambiguates by title, summarizes a chosen occurrence, and leaves chat history empty', async () => {
  const calendar = vi.fn(async () => Response.json({ hangoutLink: 'https://meet.google.com/abc-defg-hij' }));
  const adapter = new GoogleAdapter(async () => 'calendar-token', 'Asia/Kolkata', calendar);
  const event: CalEvent = {
    id: 'g-one', remoteId: 'one', title: 'Design Sync', source: 'google', organizerSelf: true, attendees: [],
    start: meeting.start, end: meeting.end,
  };
  const store = new Store({
    prefs: { ...DEFAULT_PREFS, googleClientId: 'client', geminiApiKey: 'mock-gemini' },
    events: [event, { ...event, id: 'g-other', remoteId: 'other', start: '2026-11-24T10:00:00Z', end: '2026-11-24T10:30:00Z' }],
  }, adapter);
  const getMeetToken = vi.fn(async () => 'meet-token');
  vi.stubGlobal('window', { soraDesktop: { googleToken: getMeetToken } });
  vi.stubGlobal('fetch', meetResponses());
  const assistant = new Assistant(store);
  const gemini = vi.fn(async () => '- Asha will send the draft.');
  const internals = assistant as unknown as { agentKey: string; agent: unknown; history: unknown[] };
  internals.agentKey = `mock-gemini|${DEFAULT_PREFS.geminiModel}|`;
  internals.agent = { summarizeTranscript: gemini };

  const now = new Date('2026-11-25T08:00:00Z');
  expect((await assistant.handle('Summarize the transcript', now)).text).toContain('Which meeting');
  const ambiguous = await assistant.handle('Design Sync', now);
  expect(ambiguous.cards[0]).toMatchObject({ type: 'transcript-pick', events: [{ id: 'g-other' }, { id: 'g-one' }] });
  expect(calendar).not.toHaveBeenCalled();
  const result = await assistant.handle('Fetch the transcript for Design Sync on 2026-11-23 and summarize it', now);
  expect(result).toMatchObject({
    text: '- Asha will send the draft.', transcript: true,
    cards: [{ type: 'transcript-summary', title: 'Design Sync', sourceLinks: [source] }],
  });
  expect(gemini).toHaveBeenCalledWith('Speaker 1: We approved the draft.\nSpeaker 1: Asha will send the draft.', expect.any(Number));
  expect(getMeetToken).toHaveBeenCalledWith(expect.objectContaining({ interactive: false, meet: true }));
  expect(internals.history).toEqual([]);
  expect(store.state.changes).toEqual([]);
});
