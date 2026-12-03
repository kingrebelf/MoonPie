import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test } from 'vitest';
import { summarizeTool } from '../../src/pages/agents/lib/reduce';
import { NotifyPreview, ScheduleDraftPreview, scheduleTimingOf } from '../../src/pages/agents/NotifyScheduleParts';
import { toolMeta } from '../../src/pages/agents/ToolCard';

describe('notify_me and schedule_task in a session', () => {
  const draft = { name: 'Morning digest', prompt: 'Summarise new issues.', when: 'daily', times: ['09:00'], days: [1, 2, 3, 4, 5], timezone: 'UTC', where: 'server', notify: 'failure' };

  test('labels and icons', () => {
    expect(toolMeta('notify_me').label).toBe('Message you');
    expect(toolMeta('schedule_task').label).toBe('Schedule');
  });

  test('plain-English timing and summaries', () => {
    expect(scheduleTimingOf(draft)).toBe('Every weekday at 09:00 (UTC)');
    expect(scheduleTimingOf({ when: 'once' })).toBeNull();
    expect(summarizeTool('schedule_task', draft)).toBe('Schedule Morning digest: Every weekday at 09:00 (UTC)');
    expect(summarizeTool('notify_me', { text: 'Build is green\nmore' })).toBe('Build is green');
  });

  test('the drafted schedule card shows when, where, notifications and the prompt', () => {
    const html = renderToStaticMarkup(createElement(ScheduleDraftPreview, { args: draft }));
    expect(html).toContain('Morning digest');
    expect(html).toContain('Every weekday at 09:00 (UTC)');
    expect(html).toContain('On the server, around the clock');
    expect(html).toContain('Tells you when a run fails');
    expect(html).toContain('Summarise new issues.');
    const local = renderToStaticMarkup(createElement(ScheduleDraftPreview, { args: { ...draft, where: 'local', times: undefined } }));
    expect(local).toContain('In the desktop app, while it is open');
    expect(local).toContain('timing is incomplete');
  });

  test('the message preview shows the level, title and text', () => {
    const html = renderToStaticMarkup(createElement(NotifyPreview, { args: { title: 'Build', text: 'All green <b>', level: 'success' }, output: 'Sent to 1 chat.' }));
    expect(html).toContain('Good news');
    expect(html).toContain('Build');
    expect(html).toContain('All green &lt;b&gt;');
    expect(html).toContain('Sent to 1 chat.');
    expect(html).toContain('ag-notify__bubble--success');
  });
});
