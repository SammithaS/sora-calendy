import type { Attendee, CalEvent, Slot } from '../types';
import type { DayBrief, ChangeNote } from '../calendar/tools';
import type { ScopeLabel } from './scope';
import type { Tag } from './resolve';

export interface Field { label: string; value: string; tag: Tag }

export type Card =
  | { type: 'interpretation'; intent: string; fields: Field[] }
  | { type: 'brief'; brief: DayBrief; changes: ChangeNote[] }
  | { type: 'proposal'; proposalId: string }
  | {
      type: 'slots';
      mode: 'create' | 'move';
      title: string;
      durationMin: number;
      attendees: Attendee[];
      eventId?: string;
      conflicts: CalEvent[];
      slots: (Slot & { ripple?: string; attendeeTimes?: { name: string; local: string; inHours: boolean }[] })[];
      note?: string;
    }
  | { type: 'clarify'; question: string; options: { label: string; send: string }[] }
  | { type: 'transcript-pick'; events: { id: string; label: string }[] }
  | { type: 'meet-consent'; eventId: string; title: string }
  | { type: 'transcript-summary'; title: string; sourceLinks: string[] }
  | { type: 'draft'; title: string; body: string };

export interface AssistantReply {
  text: string;
  cards: Card[];
  scope: ScopeLabel;
  engine: 'local' | 'gemini';
  /** Transcript turns are intentionally excluded from persisted feedback and chat context. */
  transcript?: boolean;
  /** Did the reply pass the grounding check (or was it built from data)? */
  grounded: boolean;
  /** Facts the reply is allowed to state (tool results for this turn). */
  facts?: unknown[];
  error?: string;
}
