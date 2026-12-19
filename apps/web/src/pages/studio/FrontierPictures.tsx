/**
 * Pictures from the frontier CLIs in Image Studio (docs/FRONTIER-CLIS.md): ChatGPT Image through Codex and Nano Banana
 * through Antigravity, each signed in with the person's own subscription on the CLIs page. They run in the CLI, not on
 * the GPUs, so they come back here (download, or use one as a reference for FLUX.2 Klein) rather than as studio jobs.
 */
import { useEffect, useState } from 'react';
import { Download, ImagePlus } from 'lucide-react';
import type { FrontierImageResult } from '@moonpie/shared';
import { Button, Callout } from '@moonpie/ui';
import { requestRaw, useQuery } from '../../api';
import { frontierApi } from '../clis/api';

export type FrontierEngineId = 'chatgpt' | 'nanobanana';

export const FRONTIER_ENGINES: Record<FrontierEngineId, { label: string; sub: string; provider: 'codex' | 'gemini' }> = {
  chatgpt: { label: 'ChatGPT Image', sub: 'Through Codex, on your ChatGPT plan · edits with reference pictures', provider: 'codex' },
  nanobanana: { label: 'Nano Banana', sub: 'Through Antigravity, on your Google plan · edits with reference pictures', provider: 'gemini' },
};

export function isFrontierEngine(id: string): id is FrontierEngineId {
  return id === 'chatgpt' || id === 'nanobanana';
}

/** The frontier picture engines this account can use now (installed, signed in or not yet known). */
export function useFrontierEngines(): FrontierEngineId[] {
  const status = useQuery('frontier:status', (signal) => frontierApi.status({ signal }).catch(() => null), { refreshMs: 60_000 });
  const providers = status.data?.providers ?? [];
  return (Object.keys(FRONTIER_ENGINES) as FrontierEngineId[]).filter((id) => {
    const p = providers.find((x) => x.provider === FRONTIER_ENGINES[id].provider);
    return Boolean(p && p.enabled && p.installed && p.sign_in !== 'signed_out');
  });
}

/** A picture behind the API's credentials, as an object URL an `<img>` can show. */
function useBlobUrl(path: string): string | null {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    let made: string | null = null;
    let live = true;
    void requestRaw('GET', path).then(async (res) => {
      if (!res.ok || !live) return;
      made = URL.createObjectURL(await res.blob());
      setUrl(made);
    }).catch(() => undefined);
    return () => {
      live = false;
      if (made) URL.revokeObjectURL(made);
    };
  }, [path]);
  return url;
}

function Picture({ url, prompt, onReference }: { url: string; prompt: string | null; onReference: (dataUrl: string, name: string) => void }) {
  const blob = useBlobUrl(url);
  const toData = async (): Promise<void> => {
    if (!blob) return;
    const data = await new Promise<string>((resolve, reject) => {
      void fetch(blob).then((r) => r.blob()).then((b) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(b);
      }, reject);
    });
    onReference(data, (prompt ?? 'picture').slice(0, 40));
  };
  return (
    <figure className="st-frontier-pic">
      {blob ? <img src={blob} alt={prompt ?? 'Picture'} /> : <div className="st-frontier-pic__wait" />}
      <figcaption>
        <Button size="sm" variant="ghost" icon={<Download size={14} />} disabled={!blob} onClick={() => {
          const a = document.createElement('a');
          a.href = blob!;
          a.download = `${(prompt ?? 'picture').replace(/[^\w -]+/g, '').slice(0, 40) || 'picture'}.png`;
          a.click();
        }}>Download</Button>
        <Button size="sm" variant="ghost" icon={<ImagePlus size={14} />} disabled={!blob} onClick={() => void toData()}>Use as reference</Button>
      </figcaption>
    </figure>
  );
}

export function FrontierResults({ results, onReference }: { results: FrontierImageResult[]; onReference: (dataUrl: string, name: string) => void }) {
  if (!results.length) return null;
  return (
    <div className="st-frontier">
      {results.map((result, i) => (
        <div key={i}>
          {result.text && <p className="st-hint">{result.text}</p>}
          <div className="st-frontier__grid">
            {result.images.map((image) => <Picture key={image.url} url={image.url} prompt={image.prompt} onReference={onReference} />)}
          </div>
        </div>
      ))}
    </div>
  );
}

export function FrontierNote({ engine }: { engine: FrontierEngineId }) {
  return (
    <Callout tone="info">
      {FRONTIER_ENGINES[engine].label} runs in {engine === 'chatgpt' ? 'Codex' : 'Antigravity'} on the server with your own subscription (CLIs page), not on the GPUs. Pictures show below this form; download one or use it as a reference.
    </Callout>
  );
}
