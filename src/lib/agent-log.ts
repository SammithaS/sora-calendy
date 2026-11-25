import { useSyncExternalStore } from 'react';

type Source = 'Gemini' | 'Calendar tool' | 'Google Calendar' | 'Google Meet' | 'Local assistant';
type Outcome = 'Running' | 'Succeeded' | 'Failed';
type Entry = { id: number; source: Source; operation: string; turn?: number; startedAt: number; finishedAt?: number; outcome: Outcome };

const listeners = new Set<() => void>();
let entries: Entry[] = [];
let nextEntry = 0;
let nextTurn = 0;

export const newAgentTurn = () => ++nextTurn;

function publish(next: Entry[]) {
  entries = next;
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useAgentLog() {
  return useSyncExternalStore(subscribe, () => entries);
}

export function clearAgentLog() {
  publish([]);
}

export function startCall(source: Source, operation: string, turn?: number) {
  const id = ++nextEntry;
  const entry: Entry = { id, source, operation, turn, startedAt: Date.now(), outcome: 'Running' };
  publish([entry, ...entries].slice(0, 100));
  return (succeeded: boolean) => {
    publish(entries.map((entry) => entry.id === id
      ? { ...entry, finishedAt: Date.now(), outcome: succeeded ? 'Succeeded' : 'Failed' }
      : entry));
  };
}

export async function logCall<T>(source: Source, operation: string, perform: () => Promise<T>, turn?: number): Promise<T> {
  const finish = startCall(source, operation, turn);
  try {
    const result = await perform();
    finish(true);
    return result;
  } catch (error) {
    finish(false);
    throw error;
  }
}
