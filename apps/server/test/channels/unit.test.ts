import { describe, expect, it } from 'vitest';
import { ChannelsConfigSchema } from '@moonpie/shared';
import { parseCommand } from '../../src/channels/commands.js';
import { ConnectorRunner, FatalConnectorError, scrubber, type Connector } from '../../src/channels/connector.js';
import { discordInviteUrl } from '../../src/channels/discord.js';
import { escapeMarkdownV2, markdownToHtml, markdownToSlack, markdownToDiscord, splitMessage } from '../../src/channels/format.js';
import { readCompletion } from '../../src/channels/index.js';
import { fallbackDecision, routeMessage, stickyContinue, validateDecision, type Complete, type RouterInput } from '../../src/channels/router.js';

const input = (over: Partial<RouterInput> = {}): RouterInput => ({
  text: 'fix the login bug',
  hasImages: false,
  current: { id: 'ses_current1', title: 'Login fixes', project_id: 'prj_a', project: 'site', state: 'finished', idle_s: 60, note: null },
  sessions: [{ id: 'ses_other22', title: 'Website redesign', project_id: 'prj_b', project: 'site-builder', state: 'finished', idle_s: 3600, note: 'Made the header.' }],
  projects: [
    { id: 'prj_a', name: 'site', description: '', sessions: 3 },
    { id: 'prj_b', name: 'site-builder', description: 'the new site', sessions: 1 },
  ],
  media: ['image'],
  ...over,
});

describe('channels: text formatting', () => {
  it('splits long text on lines and keeps code blocks closed and reopened', () => {
    const code = Array.from({ length: 80 }, (_, i) => `line ${i} of the code block`).join('\n');
    const text = `Intro paragraph.\n\`\`\`ts\n${code}\n\`\`\`\nOutro.`;
    const pieces = splitMessage(text, 400);
    expect(pieces.length).toBeGreaterThan(3);
    for (const piece of pieces) {
      expect(piece.length).toBeLessThanOrEqual(400);
      expect((piece.match(/```/g) ?? []).length % 2).toBe(0);
    }
    expect(pieces.join('\n')).toContain('line 79 of the code block');
    expect(pieces[1]?.startsWith('```ts')).toBe(true);
  });

  it('hard-cuts a single line that is longer than the limit', () => {
    const pieces = splitMessage('x'.repeat(1000), 300);
    expect(pieces.every((piece) => piece.length <= 300)).toBe(true);
    expect(pieces.join('')).toBe('x'.repeat(1000));
  });

  it('renders Markdown to Telegram HTML and escapes everything else', () => {
    const html = markdownToHtml('**bold** and *it* and `a<b>` and <script>alert(1)</script> & [site](https://example.com/?a=1&b=2)\n```js\nif (a < b) {}\n```');
    expect(html).toContain('<b>bold</b>');
    expect(html).toContain('<i>it</i>');
    expect(html).toContain('<code>a&lt;b&gt;</code>');
    expect(html).toContain('&lt;script&gt;');
    expect(html).not.toContain('<script>');
    expect(html).toContain('<a href="https://example.com/?a=1&amp;b=2">site</a>');
    expect(html).toContain('<pre><code class="language-js">if (a &lt; b) {}</code></pre>');
    expect(markdownToHtml('[x](javascript:alert(1))')).not.toContain('href');
    expect(markdownToHtml('snake_case_name stays')).toBe('snake_case_name stays');
  });

  it('escapes MarkdownV2, Slack and Discord text', () => {
    expect(escapeMarkdownV2('a_b*c[d](e)!')).toBe('a\\_b\\*c\\[d\\]\\(e\\)\\!');
    expect(markdownToSlack('**bold** <@U123> [a](https://x.y)')).toBe('*bold* &lt;@U123&gt; <https://x.y|a>');
    expect(markdownToDiscord('ping @everyone')).not.toContain('@everyone');
  });

  it('scrubs tokens from messages', () => {
    const scrub = scrubber(() => ['123456:SECRETSECRET']);
    expect(scrub('GET https://api.telegram.org/bot123456:SECRETSECRET/getMe failed')).not.toContain('SECRETSECRET');
    expect(scrub('bot987654:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA')).toBe('bot***');
    expect(scrub('xoxb-1234567890-abcdefghijk')).toBe('xoxb-***');
  });

  it('builds a Discord invite URL with the bot and command scopes', () => {
    const url = discordInviteUrl('123');
    expect(url).toContain('client_id=123');
    expect(url).toContain('scope=bot+applications.commands');
    expect(url).toMatch(/permissions=\d+/);
  });
});

describe('channels: commands', () => {
  it('parses commands and aliases, and leaves other text alone', () => {
    expect(parseCommand('/new site-builder add a footer')).toEqual({ name: 'new', args: 'site-builder add a footer' });
    expect(parseCommand('/start')).toEqual({ name: 'help', args: '' });
    expect(parseCommand('/DENY not now')).toEqual({ name: 'deny', args: 'not now' });
    expect(parseCommand('/usr/bin/ls is a path')).toBeNull();
    expect(parseCommand('/frobnicate')).toBeNull();
    expect(parseCommand('hello')).toBeNull();
  });

  it('has defaults for every setting', () => {
    const config = ChannelsConfigSchema.parse({});
    expect(config.defaults.max_mode).toBe('auto');
    expect(config.allow_bypass).toBe(false);
    expect(config.router.enabled).toBe(true);
    expect(config.public_base_url).toBe('');
  });
});

describe('channels: router', () => {
  const scripted = (calls: { name: string; arguments: Record<string, unknown> }[][]): Complete => {
    let index = 0;
    return async () => {
      const step = calls[Math.min(index, calls.length - 1)] ?? [];
      index += 1;
      return { content: null, tool_calls: step.map((call, i) => ({ id: `c${index}_${i}`, function: { name: call.name, arguments: JSON.stringify(call.arguments) } })) };
    };
  };
  const options = { timeoutS: 5, maxSteps: 3, stickyS: 0 };

  it('continues, switches, starts new work, asks which project, answers status and one-offs', async () => {
    expect((await routeMessage(input(), scripted([[{ name: 'route', arguments: { action: 'continue' } }]]), {}, options)).decision).toEqual({ action: 'continue' });
    expect((await routeMessage(input(), scripted([[{ name: 'route', arguments: { action: 'switch', session_id: 'ses_other22' } }]]), {}, options)).decision).toEqual({ action: 'switch', session_id: 'ses_other22' });
    expect((await routeMessage(input(), scripted([[{ name: 'route', arguments: { action: 'new', project_id: 'prj_b', title: 'Footer' } }]]), {}, options)).decision).toEqual({ action: 'new', project_id: 'prj_b', title: 'Footer' });
    expect((await routeMessage(input(), scripted([[{ name: 'route', arguments: { action: 'ask_project', question: 'Which one?', project_ids: ['prj_a', 'prj_b'] } }]]), {}, options)).decision).toMatchObject({ action: 'ask_project', project_ids: ['prj_a', 'prj_b'] });
    expect((await routeMessage(input(), scripted([[{ name: 'route', arguments: { action: 'status' } }]]), {}, options)).decision).toEqual({ action: 'status' });
    expect((await routeMessage(input(), scripted([[{ name: 'route', arguments: { action: 'oneoff', kind: 'image', prompt: 'a cat' } }]]), {}, options)).decision).toEqual({ action: 'oneoff', kind: 'image', prompt: 'a cat' });
  });

  it('uses its list tools before deciding', async () => {
    let listed = false;
    const result = await routeMessage(
      input(),
      scripted([[{ name: 'list_schedules', arguments: {} }], [{ name: 'route', arguments: { action: 'status' } }]]),
      { listSchedules: async () => { listed = true; return [{ name: 'nightly', enabled: true, next: null, last: 'ok' }]; } },
      options,
    );
    expect(listed).toBe(true);
    expect(result.by).toBe('model');
  });

  it('refuses decisions about things the identity cannot see, and falls back', async () => {
    const result = await routeMessage(input(), scripted([[{ name: 'route', arguments: { action: 'switch', session_id: 'ses_someone_else' } }]]), {}, options);
    expect(result.by).toBe('fallback');
    expect(result.decision).toEqual({ action: 'continue' });
    expect(validateDecision({ action: 'new', project_id: 'prj_secret' }, input())).toBeNull();
    expect(validateDecision({ action: 'oneoff', kind: 'video', prompt: 'x' }, input())).toBeNull();
  });

  it('falls back to rules when the model fails or times out', async () => {
    const failing: Complete = async () => {
      throw new Error('model unavailable');
    };
    expect((await routeMessage(input(), failing, {}, options)).decision).toEqual({ action: 'continue' });
    const hanging: Complete = (_body, signal) => new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('timeout'))));
    const slow = await routeMessage(input(), hanging, {}, { ...options, timeoutS: 1 });
    expect(slow.by).toBe('fallback');
  });

  it('has sensible plain rules', () => {
    expect(fallbackDecision(input({ text: 'status?' }))).toEqual({ action: 'status' });
    expect(fallbackDecision(input())).toEqual({ action: 'continue' });
    expect(fallbackDecision(input({ current: null, projects: [] }))).toEqual({ action: 'new', project_id: null });
    expect(fallbackDecision(input({ current: null, projects: [{ id: 'prj_a', name: 'site', description: '', sessions: 0 }] }))).toEqual({ action: 'new', project_id: 'prj_a' });
    expect(fallbackDecision(input({ current: null, text: 'work on site-builder please' }))).toEqual({ action: 'new', project_id: 'prj_b' });
    expect(fallbackDecision(input({ current: null, text: 'something' }))).toMatchObject({ action: 'ask_project' });
  });

  it('sticks to the current session for quick follow-ups unless asked otherwise', () => {
    expect(stickyContinue(input({ text: 'yes go on' }), 300)).toBe(true);
    expect(stickyContinue(input({ text: 'start a new session for the docs' }), 300)).toBe(false);
    expect(stickyContinue(input({ text: 'what is running?' }), 300)).toBe(false);
    expect(stickyContinue(input(), 0)).toBe(false);
  });

  it('assembles a streamed completion with tool calls', async () => {
    const chunks = [
      ': queue 1\n\n',
      'data: {"choices":[{"delta":{"role":"assistant"}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"route","arguments":""}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\\"action\\":"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"status\\"}"}}]}}]}\n\ndata: [DONE]\n\n',
    ];
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
        controller.close();
      },
    });
    const result = await readCompletion(body);
    expect(result.tool_calls).toEqual([{ id: 'call_1', function: { name: 'route', arguments: '{"action":"status"}' } }]);
  });
});

describe('channels: connector supervision', () => {
  const fake = (behaviour: () => Promise<void>, connected = true): Connector => ({
    platform: 'telegram', maxText: 4096, buttons: true,
    verify: async () => ({ bot: { id: '1', username: 'b', display_name: 'b', link: null }, warnings: [], inviteUrl: null }),
    run: async (_sink, signal, onConnected) => {
      if (connected) onConnected();
      await behaviour();
      if (signal.aborted) return;
    },
    send: async () => '1', edit: async () => undefined, sendFile: async () => '1', typing: async () => undefined,
  });

  it('reconnects with backoff and records the (scrubbed) error', async () => {
    let runs = 0;
    const runner = new ConnectorRunner('c1', fake(async () => {
      runs += 1;
      throw new Error('lost connection to bot123456:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA');
    }), () => undefined, scrubber(() => []), () => undefined, { minMs: 20, maxMs: 80 });
    runner.start();
    // Wait for the retries rather than a fixed time: under a loaded test run a fixed 400 ms saw only 2 attempts.
    const deadline = Date.now() + 10_000;
    while (runs <= 2 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
    await runner.stop();
    expect(runs).toBeGreaterThan(2);
    expect(runner.status.restarts).toBeGreaterThan(1);
    expect(runner.status.last_error).toContain('bot***');
    expect(runner.status.last_error).not.toContain('AAAAAAAA');
    expect(runner.status.state).toBe('stopped');
  });

  it('stops for good on a fatal error', async () => {
    let runs = 0;
    const runner = new ConnectorRunner('c2', fake(async () => {
      runs += 1;
      throw new FatalConnectorError('token refused');
    }), () => undefined, scrubber(() => []), () => undefined, { minMs: 10, maxMs: 20 });
    runner.start();
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(runs).toBe(1);
    expect(runner.status.state).toBe('failed');
    expect(runner.status.last_error).toBe('token refused');
    await runner.stop();
  });
});
