const MEET_API = 'https://meet.googleapis.com/v2';
export const MEET_SCOPE = 'https://www.googleapis.com/auth/meetings.space.readonly';

interface Conference { name: string; startTime: string; endTime?: string }
interface Transcript { name: string; state: string; docsDestination?: { exportUri?: string } }
interface Entry { text?: string; participant?: string }

export class MeetConsentRequired extends Error {}

export function meetCode(url: string | undefined): string | null {
  if (!url) return null;
  try {
    const link = new URL(url);
    if (link.origin !== 'https://meet.google.com') return null;
    return /^\/([a-z]{3}-[a-z]{4}-[a-z]{3})\/?$/i.exec(link.pathname)?.[1].toLowerCase() ?? null;
  } catch { return null; }
}

function docsLink(value?: string): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.origin === 'https://docs.google.com' && url.pathname.startsWith('/document/') ? url.href : null;
  } catch { return null; }
}

export async function fetchMeetTranscript(
  meeting: { code: string; start: string; end: string },
  accessToken: string,
  fetchFn: typeof fetch = fetch,
): Promise<{ text: string; sourceLinks: string[] }> {
  if (!/^[a-z]{3}-[a-z]{4}-[a-z]{3}$/.test(meeting.code)) throw new Error('This event has no Google Meet link.');
  async function list<T>(path: string, field: string, filter?: string): Promise<T[]> {
    const items: T[] = [];
    let page: string | undefined;
    do {
      const params = new URLSearchParams({ pageSize: '100' });
      if (filter) params.set('filter', filter);
      if (page) params.set('pageToken', page);
      const res = await fetchFn(`${MEET_API}/${path}?${params}`, {
        headers: { Authorization: `Bearer ${accessToken}` },
        cache: 'no-store', signal: AbortSignal.timeout(15000),
      });
      if (res.status === 401) throw new MeetConsentRequired('Authorize Google Meet to continue.');
      if (res.status === 403) throw new Error('Google denied transcript access. Check that the Meet API is enabled and that your account can open the transcript.');
      if (res.status === 404) throw new Error('Google Meet could not find that conference or transcript.');
      if (!res.ok) throw new Error('Google Meet could not retrieve the transcript. Try again later.');
      const body = await res.json();
      items.push(...(body[field] ?? []));
      page = body.nextPageToken;
    } while (page);
    return items;
  }

  const start = Date.parse(meeting.start);
  const early = new Date(start - 30 * 60_000).toISOString();
  const records = await list<Conference>('conferenceRecords', 'conferenceRecords',
    `space.meeting_code = "${meeting.code}" AND start_time >= "${early}" AND start_time <= "${new Date(meeting.end).toISOString()}"`);
  const conference = records
    .filter((record) => /^conferenceRecords\/[\w-]+$/.test(record.name) && (!record.endTime || Date.parse(record.endTime) >= start))
    .sort((a, b) => Math.abs(Date.parse(a.startTime) - start) - Math.abs(Date.parse(b.startTime) - start))[0];
  if (!conference) throw new Error('Google Meet has no conference record for that calendar occurrence.');
  if (!conference.endTime) throw new Error('That Google Meet is still in progress. Try after it ends.');

  const transcriptList = await list<Transcript>(`${conference.name}/transcripts`, 'transcripts');
  const sourceLinks = new Set<string>();
  const lines: string[] = [];
  const speakers = new Map<string, number>();
  for (const transcript of transcriptList) {
    if (transcript.state === 'STARTED' || !transcript.name.startsWith(`${conference.name}/transcripts/`)
      || !/^conferenceRecords\/[\w-]+\/transcripts\/[\w-]+$/.test(transcript.name)) continue;
    const link = docsLink(transcript.docsDestination?.exportUri);
    if (link) sourceLinks.add(link);
    for (const entry of await list<Entry>(`${transcript.name}/entries`, 'transcriptEntries')) {
      if (!entry.text?.trim()) continue;
      const participant = entry.participant;
      if (participant && !speakers.has(participant)) speakers.set(participant, speakers.size + 1);
      lines.push(participant ? `Speaker ${speakers.get(participant)}: ${entry.text.trim()}` : entry.text.trim());
    }
  }
  if (!lines.length) throw new Error('Google Meet has no transcript text for that occurrence. Transcription must have been enabled, and Google Meet entries are available for 30 days.');
  return { text: lines.join('\n'), sourceLinks: [...sourceLinks] };
}
