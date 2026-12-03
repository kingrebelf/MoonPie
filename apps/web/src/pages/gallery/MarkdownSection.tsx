import { useEffect, useRef, useState } from 'react';
import { Play, Square } from 'lucide-react';
import { Button } from '@moonpie/ui';
import { CodeBlock, CopyButton, DiffView, InlineCode, Markdown } from '@moonpie/ui/markdown';
import { SpecGrid, Specimen } from './kit';

const SAMPLE = `## Moving a model to another card

Moon-Pie keeps **home** models warm and lets a neighbour *borrow* a card when a queue grows. To move the language model by hand:

1. Open **Settings → Pool** and pick the model.
2. Choose a new home GPU, for example \`GPU 2\`.
3. Save. Running requests finish first, then the swap takes about 40 seconds.

> Swaps never drop a request. Anything in flight completes on the old card.

| Model | Home | VRAM | State |
| :-- | :-- | --: | :-- |
| qwen3.8-27b | GPU 0 | 23.3 GiB | busy |
| TRELLIS.2 | GPU 1 | 14.8 GiB | ready |
| FLUX.2 Klein | GPU 2 | 9.6 GiB | ready |

Check the result from a terminal:

\`\`\`bash
curl -s http://127.0.0.1:7800/api/pool | jq '.gpus[] | {index, role, residents}'
\`\`\`

- [x] Requests drained
- [x] Model unloaded from GPU 0
- [ ] Warm-up prompt sent

See the [architecture notes](https://example.com/docs/architecture) for how borrowing is decided, or press ~~F5~~ nothing at all: the monitor updates itself.
`;

const TS = `import { createColorMap } from '@moonpie/ui/charts';

// Colour follows the model, never its rank in a list.
const colorFor = createColorMap(['qwen', 'trellis', 'flux']);

export function legend(models: readonly string[]) {
  return models.map((id) => ({ id, label: id, color: colorFor(id) }));
}`;

const PY = `from openai import OpenAI

client = OpenAI(base_url="http://127.0.0.1:7800/v1", api_key=os.environ["MOONPIE_KEY"])

stream = client.chat.completions.create(
    model="qwen3.8-27b",
    messages=[{"role": "user", "content": "Name three moons."}],
    stream=True,
)
for chunk in stream:
    print(chunk.choices[0].delta.content or "", end="")`;

const JSON_SAMPLE = `{
  "index": 2,
  "role": "borrowed",
  "util": 94,
  "residents": [
    { "id": "flux", "vram_mb": 9800, "state": "ready" },
    { "id": "qwen", "vram_mb": 16900, "state": "busy" }
  ],
  "throttled": true
}`;

const LONG = `MOONPIE_LISTEN=127.0.0.1:7800 MOONPIE_DATA=/var/lib/moonpie MOONPIE_LOG=info moonpie serve --pool auto --warm qwen3.8-27b,trellis2,flux2-klein --tunnel off`;

const DIFF = `--- a/pool.toml
+++ b/pool.toml
@@ -4,9 +4,10 @@
 [models.qwen]
 kind = "llm"
-home_gpu = 0
-context = 32768
+home_gpu = 2
+context = 65536
 replicas = 2
+borrow = true
 
 [models.trellis]
 kind = "3d"`;

export default function MarkdownSection() {
  const [shown, setShown] = useState(SAMPLE.length);
  const [streaming, setStreaming] = useState(false);
  const timer = useRef(0);
  useEffect(() => () => window.clearInterval(timer.current), []);

  const start = () => {
    window.clearInterval(timer.current);
    setShown(0);
    setStreaming(true);
    timer.current = window.setInterval(() => {
      setShown((n) => {
        // Tokens arrive in uneven bursts, like a real model stream.
        const next = Math.min(SAMPLE.length, n + 3 + Math.floor(Math.random() * 14));
        if (next >= SAMPLE.length) {
          window.clearInterval(timer.current);
          setStreaming(false);
        }
        return next;
      });
    }, 45);
  };
  const stop = () => {
    window.clearInterval(timer.current);
    setStreaming(false);
    setShown(SAMPLE.length);
  };

  return (
    <SpecGrid min={340}>
      <Specimen name="Markdown" note={streaming ? `streaming · ${shown} of ${SAMPLE.length} characters` : 'headings, lists, table, quote, tasks, fenced code, links'} span={2} layout="stack"
        actions={streaming
          ? <Button size="sm" icon={<Square size={12} aria-hidden />} onClick={stop}>Finish</Button>
          : <Button size="sm" variant="primary" icon={<Play size={12} aria-hidden />} onClick={start}>Simulate streaming</Button>}>
        <div className="gal-md" aria-live="polite" aria-busy={streaming}>
          <Markdown source={SAMPLE.slice(0, shown)} streaming={streaming} />
        </div>
      </Specimen>
      <Specimen name="DiffView" note="unified diff, old and new line numbers" layout="flush">
        <DiffView diff={DIFF} filename="pool.toml" />
      </Specimen>
      <Specimen name="CodeBlock" note='language="ts" · filename · showLineNumbers' span={2} layout="flush">
        <CodeBlock code={TS} language="ts" filename="legend.ts" showLineNumbers />
      </Specimen>
      <Specimen name="InlineCode · CopyButton" layout="stack">
        <p>Set <InlineCode>MOONPIE_LISTEN</InlineCode> to change the port, then restart with <InlineCode>moonpie serve</InlineCode>.</p>
        <p className="mp-dim">Model ids such as <InlineCode>qwen3.8-27b-uncensored</InlineCode> wrap inside a sentence without breaking the line height.</p>
        <div className="gal-copyrow">
          <code className="mp-mono mp-truncate">http://127.0.0.1:7800/v1</code>
          <CopyButton text="http://127.0.0.1:7800/v1" label="Copy" />
        </div>
      </Specimen>
      <Specimen name="CodeBlock" note='language="python"' span={2} layout="flush">
        <CodeBlock code={PY} language="python" />
      </Specimen>
      <Specimen name="CodeBlock" note='language="json" · maxHeight' layout="flush">
        <CodeBlock code={JSON_SAMPLE} language="json" maxHeight={180} />
      </Specimen>
      <Specimen name="CodeBlock" note='language="bash" · long line scrolls' span={2} layout="flush">
        <CodeBlock code={LONG} language="bash" />
      </Specimen>
      <Specimen name="CodeBlock" note="wrap" layout="flush">
        <CodeBlock code={LONG} language="bash" wrap />
      </Specimen>
    </SpecGrid>
  );
}
