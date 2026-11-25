import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { WeekGrid } from '../src/components/WeekGrid';
import type { CalEvent } from '../src/lib/types';

function renderEvent(start: string, end: string) {
  const event: CalEvent = {
    id: 'test-event', title: 'Overnight trip', start, end,
    attendees: [], organizerSelf: true, source: 'google',
  };
  return renderToStaticMarkup(createElement(WeekGrid, {
    weekStart: '2026-11-23', events: [event], tz: 'Asia/Kolkata', highlight: [], onSelect: () => {},
  }));
}

it('shows a late-night event and its morning continuation in the week grid', () => {
  const html = renderEvent('2026-11-25T21:17:00+05:30', '2026-11-26T06:10:00+05:30');
  expect(html).toContain('9:17 pm–12 am');
  expect(html).toContain('12 am–6:10 am');
  expect(html.match(/title="Overnight trip/g)).toHaveLength(2);
});

it('shows a continuation from before the displayed week and stops at midnight', () => {
  const html = renderEvent('2026-11-22T23:00:00+05:30', '2026-11-24T00:00:00+05:30');
  expect(html).toContain('12 am–12 am');
  expect(html.match(/title="Overnight trip/g)).toHaveLength(1);
});
