import { useState } from 'react';
import { Bot, Check, Copy, Download } from 'lucide-react';
import { Button, Callout, copyText } from '@moonpie/ui';
import { ApiError, api } from '../../../api';
import { useAuth } from '../../../app/auth';
import { SetCard } from '../shared';

const said = (e: unknown): string => (e instanceof ApiError && e.isNetwork ? 'The server did not answer.' : e instanceof Error && e.message ? e.message.replace(/^./, (c) => c.toUpperCase()) : 'The brief could not be made.');

/**
 * Settings → Network: "Copy brief for your AI assistant" and "Download .md". The server builds the brief
 * (`GET /api/system/setup-brief`, owner session only) from an allow-list of facts, so it carries no secret; the
 * download appends the full guide (docs/AI-SETUP-BRIEF.md) for an assistant that has no copy of the repository.
 */
export default function SetupBriefCard() {
  const { role } = useAuth();
  const [busy, setBusy] = useState<'copy' | 'download' | null>(null);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [next, setNext] = useState<string | null>(null);
  if (role !== 'owner') return null;

  const copy = async (): Promise<void> => {
    setBusy('copy');
    setError(null);
    try {
      const brief = await api.system.setupBrief(false);
      setNext(brief.next_step ? `${brief.next_step.title}: ${brief.next_step.fix ?? brief.next_step.detail}` : 'Nothing left to do.');
      if (!(await copyText(brief.markdown))) throw new Error('The browser did not allow copying. Use Download instead.');
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch (e) {
      setError(said(e));
    } finally {
      setBusy(null);
    }
  };

  const download = async (): Promise<void> => {
    setBusy('download');
    setError(null);
    try {
      const brief = await api.system.setupBrief(true);
      setNext(brief.next_step ? `${brief.next_step.title}: ${brief.next_step.fix ?? brief.next_step.detail}` : 'Nothing left to do.');
      const url = URL.createObjectURL(new Blob([brief.markdown], { type: 'text/markdown;charset=utf-8' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = `moonpie-setup-brief-${brief.generated_at.slice(0, 10)}.md`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 4000);
    } catch (e) {
      setError(said(e));
    } finally {
      setBusy(null);
    }
  };

  return (
    <SetCard
      icon={<Bot size={18} />}
      title="Hand it to your AI assistant"
      description={<>A sanitised brief of this install (what is set up, what is missing, the next step) for Claude or any coding agent, so it can take Moon-Pie online safely. It never contains keys, tokens, passwords or two-factor secrets. On the server: <code>moonpie-server setup-brief</code>.</>}
    >
      <div className="mp-row mp-row--wrap" style={{ gap: 8 }} data-testid="setup-brief">
        <Button size="sm" icon={copied ? <Check size={14} /> : <Copy size={14} />} loading={busy === 'copy'} onClick={() => void copy()} data-testid="setup-brief-copy">{copied ? 'Copied' : 'Copy brief for your AI assistant'}</Button>
        <Button size="sm" variant="ghost" icon={<Download size={14} />} loading={busy === 'download'} onClick={() => void download()} data-testid="setup-brief-download">Download .md</Button>
      </div>
      {next && <p className="set-note" data-testid="setup-brief-next">Next step: {next}</p>}
      {error && <Callout tone="danger" title="No brief">{error}</Callout>}
    </SetCard>
  );
}
