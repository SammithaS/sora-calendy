// Core domain types shared by the store, tools, AI layer and UI.

export interface Attendee {
  name: string;
  email?: string;
  /** IANA time zone, e.g. "Europe/London". */
  tz?: string;
}

export type EventSource = 'sample' | 'google' | 'assistant';

export interface CalEvent {
  id: string;
  title: string;
  /** ISO 8601 instant (UTC). */
  start: string;
  /** ISO 8601 instant (UTC). */
  end: string;
  /** Calendar dates with an exclusive end, for all-day entries. */
  allDay?: { start: string; end: string };
  attendees: Attendee[];
  /** True when the current user organises the event. */
  organizerSelf: boolean;
  organizer?: string;
  source: EventSource;
  kind?: 'meeting' | 'focus';
  optional?: boolean;
  external?: boolean;
  description?: string;
  status?: 'confirmed' | 'cancelled';
  /** Google etag / remote id when synced. */
  remoteId?: string;
  updatedAt?: string;
}

export interface Prefs {
  timezone: string;
  workStart: number; // hour, 0-23, in user tz
  workEnd: number;
  meetingBudgetHours: number;
  /** Learned slot-ranking weights. */
  weights: SlotWeights;
  /** Human-readable things the ranker has learned. */
  learned: string[];
  geminiApiKey: string;
  geminiModel: string;
  googleClientId: string;
  /** Desktop app only: Google requires the (non-confidential) secret of a Desktop-type OAuth client. */
  googleClientSecret: string;
  mode: 'sample' | 'live';
}

export interface SlotWeights {
  morning: number; // preference for slots before 12:00
  afternoon: number; // preference for slots 12:00-17:00
  cluster: number; // preference for adjacency to existing meetings
  protectFocus: number; // penalty for eating long free stretches
  soon: number; // preference for earlier days
  earliestHour: number; // learned "never before" hour
}

export interface Slot {
  start: string;
  end: string;
  score?: number;
  reason?: string;
}

export type ProposalKind = 'create' | 'move' | 'delete';

export interface ProposalItem {
  kind: ProposalKind;
  eventId?: string; // for move/delete
  before?: CalEvent; // for move/delete
  after?: CalEvent; // for create/move
  conflicts: CalEvent[];
  warnings: string[];
}

export interface Proposal {
  id: string;
  title: string;
  items: ProposalItem[];
  ripple?: RippleReport;
  /** True when the proposal was triggered by event content rather than by the user. */
  fromEventContent?: boolean;
  status: 'pending' | 'applied' | 'failed' | 'undone' | 'dismissed';
  error?: string;
  changeId?: string;
}

export interface DayHealth {
  date: string; // yyyy-MM-dd in user tz
  meetingHours: number;
  meetingCount: number;
  backToBack: { start: string; end: string; count: number }[];
  /** Every run of 2+ meetings with gaps under 10 minutes. */
  allRuns: { start: string; end: string; count: number }[];
  longestFree: number; // minutes inside working hours
  focusMinutes: number;
  overlaps: [CalEvent, CalEvent][];
}

export interface HealthFlag {
  id: string;
  date: string;
  severity: 'warn' | 'info';
  text: string;
  fix: 'focus' | 'spread' | 'resolveOverlap';
}

export interface WeekHealth {
  days: DayHealth[];
  totalMeetingHours: number;
  flags: HealthFlag[];
}

export interface RippleReport {
  messages: string[];
  budget?: { before: number; after: number; limit: number; over: boolean; tradeoffs: string[] };
  attendeeTimes?: { name: string; tz: string; local: string; inHours: boolean }[];
}

export interface Change {
  id: string;
  at: string;
  label: string;
  ops: { before: CalEvent | null; after: CalEvent | null; notifyGuests?: boolean }[];
  undone?: boolean;
}
