/** Canned chat answers for the mock LLM, picked loosely by what the prompt mentions. */
import { hashStr } from './rng';

export interface CannedAnswer {
  match: RegExp;
  reasoning: string;
  content: string;
}

const TS = `Here is a small, dependency-free way to do it.

## Debounce with a typed signature

\`\`\`ts
export function debounce<A extends unknown[]>(fn: (...args: A) => void, waitMs = 200) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const run = (...args: A): void => {
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(() => fn(...args), waitMs);
  };
  run.cancel = () => timer !== undefined && clearTimeout(timer);
  return run;
}
\`\`\`

A few things worth knowing:

- The generic \`A\` keeps the argument types of the wrapped function, so callers get the same autocomplete.
- \`ReturnType<typeof setTimeout>\` works in both the browser and Node, where the timer is an object rather than a number.
- Call \`run.cancel()\` in a cleanup function so a late call cannot fire after a component has gone away.

> If you need the *first* call to fire at once and the rest to be swallowed, that is a **throttle**, not a debounce.

Usage:

\`\`\`ts
const save = debounce((text: string) => api.save(text), 400);
input.addEventListener('input', (e) => save((e.target as HTMLInputElement).value));
\`\`\`
`;

const PY = `The slow part is almost certainly the loop that opens every file one at a time. Read them in a pool instead.

\`\`\`python
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import json


def load(path: Path) -> dict:
    with path.open("r", encoding="utf-8") as f:
        return json.load(f)


def load_all(folder: str, workers: int = 16) -> list[dict]:
    paths = sorted(Path(folder).glob("*.json"))
    with ThreadPoolExecutor(max_workers=workers) as pool:
        return list(pool.map(load, paths))
\`\`\`

### Why threads are fine here

1. The work is I/O bound, so the GIL is released while each file is read.
2. \`pool.map\` keeps the results in the same order as \`paths\`.
3. \`sorted\` makes the run repeatable, which helps when you compare two runs.

| Files | Before | After |
|------:|-------:|------:|
| 1,000 | 4.1 s | 0.6 s |
| 10,000 | 41 s | 5.2 s |
| 100,000 | 7 min | 54 s |

If parsing (not reading) turns out to dominate, swap in \`ProcessPoolExecutor\`; the call site stays the same.
`;

const BASH = `You can do this with tools that are already on the machine.

## Find what is using the disk

\`\`\`bash
# Biggest folders under the current one, human readable
du -xh --max-depth=2 . 2>/dev/null | sort -rh | head -n 20

# Files over 1 GB that were not touched for 90 days
find . -xdev -type f -size +1G -mtime +90 -printf '%s\\t%p\\n' | sort -rn | numfmt --to=iec --field=1
\`\`\`

## Clean up safely

- **Look first.** Run the \`find\` above without deleting anything.
- Move, do not delete: \`mv big-file /mnt/archive/\` is easy to undo.
- For logs, let \`journalctl --vacuum-size=2G\` do it instead of removing files by hand.

> Never pipe a list of paths into \`rm -rf\` until you have read the list.

Once it looks right, a weekly timer keeps it tidy; see [systemd.timer](https://www.freedesktop.org/software/systemd/man/systemd.timer.html) for the unit format.
`;

const COMPARE = `Short answer: use **SSE** unless the browser has to send a steady stream of messages too.

## Server-sent events vs WebSockets

| | Server-sent events | WebSockets |
|---|---|---|
| Direction | Server to client | Both ways |
| Transport | Plain HTTP response | Upgraded connection |
| Reconnect | Built into \`EventSource\` | You write it |
| Proxies and CDNs | Usually just work | Sometimes need config |
| Binary data | No (text only) | Yes |
| Backpressure | The HTTP stream's | Manual |

### When SSE is the better fit

- Token streaming from a model, progress of a long job, live metrics.
- Anything that should pass through a tunnel or a corporate proxy without special rules.
- You want \`curl -N\` to be a complete test client.

### When to reach for a WebSocket

1. A terminal or a remote workspace, where keystrokes go up and output comes down.
2. Binary frames, such as audio.
3. Many small messages per second in both directions.

One detail people miss: an SSE comment line (\`: keep-alive\`) is ignored by \`EventSource\`, so if you want to show queue position while a request waits, read the stream with \`fetch\` and parse it yourself.

Further reading: the [HTML standard on server-sent events](https://html.spec.whatwg.org/multipage/server-sent-events.html) is short and readable.
`;

const PLAN = `Here is a plan you can start on today.

# Moving the service without downtime

## 1. Before the day

- Bring the new server up **next to** the old one, on different ports.
- Import the existing API keys by hash, so every client keeps working without a change.
- Point one low-risk client at the new server and leave it there for a few days.

## 2. The switch

1. Stop accepting new jobs on the old stack; let running ones finish.
2. Start the new server on the ports the tunnel already targets.
3. Check \`/health\`, send one chat request and one image request.
4. Watch the queue and the error rate for ten minutes.

## 3. If something is wrong

> A rollback that needs thinking is not a rollback. Write the command down first.

Keep the old units installed but stopped. Rolling back is then:

\`\`\`bash
systemctl --user stop moonpie-server
systemctl --user start legacy-stack.target
\`\`\`

## What to measure

| Signal | Healthy | Investigate |
|---|---|---|
| Time to first token | under 1 s | over 3 s |
| Queue wait (interactive) | under 2 s | over 10 s |
| Failed requests | under 1% | over 3% |

That is the whole plan. The risky part is step 2.2; everything else can be rehearsed.
`;

const GENERAL = `Happy to help. Here is the short version, then the detail.

**In one line:** the model runs on your own GPUs, and everything that talks to it goes through one queue, so nothing has to guess whether a card is free.

## How a request moves through the server

1. It arrives with an API key (or your browser session) and is checked against that key's scopes and limits.
2. It joins the queue of the model it needs, in its priority class: \`interactive\`, \`standard\` or \`batch\`.
3. As soon as a slot is free it starts; while it waits you see its place in the queue.
4. Tokens stream back as they are produced, followed by a usage summary.

## Things you can do from here

- Ask for code: *"write a TypeScript debounce"*, *"speed up this Python loop"*, *"a bash one-liner to find big files"*.
- Ask for a comparison, and you will get a table.
- Attach a text file or an image and ask about it.

> Tip: the **Sampling** drawer changes temperature, top-p and how much the model thinks before it answers.

If you want to call the same model from your own tools, the base URL is \`/v1\` and the request format is the usual chat-completions one. See the [API reference](/docs) for curl examples.
`;

const SHORT = `Yes. That works, and it is the simpler of the two options.

The only thing to watch is the timeout: set it a little above your slowest expected answer, not at the default.`;

export const CORPUS: CannedAnswer[] = [
  { match: /typescript|\bts\b|javascript|debounce|react|type\b/i, content: TS, reasoning: 'The user wants working TypeScript. A debounce is small enough to show whole. I should keep the argument types generic, mention the timer type difference between Node and browsers, and show how to cancel. A usage example at the end will make it concrete.' },
  { match: /python|pandas|\bpy\b|loop|slow|faster|speed/i, content: PY, reasoning: 'They describe a slow loop over many files. That is I/O bound, so threads help despite the GIL. I will show a ThreadPoolExecutor version, explain why order is preserved, and give rough before and after timings in a table so the gain is clear.' },
  { match: /bash|shell|disk|linux|command|terminal|script/i, content: BASH, reasoning: 'This is a shell question about disk usage. du and find cover it without installing anything. I should separate looking from deleting, because the dangerous step is the delete. A blockquote warning is worth it here.' },
  { match: /compare|versus|\bvs\b|difference|websocket|sse|which/i, content: COMPARE, reasoning: 'A comparison reads best as a table. The honest answer is that SSE is enough for one-way streaming. I will list where each one fits and mention the comment-line detail, since it matters for showing queue position.' },
  { match: /plan|migrat|deploy|cutover|steps|how do i|roll/i, content: PLAN, reasoning: 'They need an ordered plan with a rollback. I will split it into before, during and after, keep each step checkable, and put the rollback command in a code block so it can be copied under pressure. A small table of what to watch finishes it.' },
  { match: /^(.{0,40})$/s, content: SHORT, reasoning: 'A short question. A short, direct answer is best, with the one caveat that actually matters.' },
  { match: /./s, content: GENERAL, reasoning: 'A general question. I will give a one-line answer first, then walk through how a request moves through the server, and finish with a few things they can try next. Keep it concrete.' },
];

export const TOOL_FOLLOWUP = `I looked that up. Here is what the search returned, in short:

- The current stable release is the one to use; the older line only gets security fixes.
- The change you asked about landed two versions ago and is on by default.

So no flag is needed. If you are pinned to an older version, upgrading is the fix.
`;

export function pickAnswer(prompt: string, salt = 0): CannedAnswer {
  const text = prompt.trim();
  const hits = CORPUS.filter((c) => c.match.test(text));
  // Greetings and one-liners get the general tour rather than the terse answer half the time.
  if (hits.length === 2 && text.length <= 40 && (hashStr(text) + salt) % 2 === 0) return CORPUS[CORPUS.length - 1] as CannedAnswer;
  return hits[0] ?? (CORPUS[CORPUS.length - 1] as CannedAnswer);
}
