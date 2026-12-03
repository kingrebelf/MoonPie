/**
 * Transcript pieces for the `browser` tool (main/browser/tool.ts): an icon per action, and a body with an address
 * bar, the page text, screenshots, a "Show browser" button and a clear note when a form submit was stopped.
 */
import type { ReactNode } from 'react';
import {
  ArrowDownUp,
  ArrowLeft,
  ArrowRight,
  BookOpenText,
  Camera,
  Eye,
  Globe,
  Hourglass,
  Keyboard,
  Link2,
  Lock,
  LockOpen,
  MousePointerClick,
  ShieldAlert,
  TextCursorInput,
  XCircle,
} from 'lucide-react';
import { Button } from '@moonpie/ui';
import type { ToolItem } from '../../../shared/transcript';
import { call, errorMessage } from '../../lib/ipc';
import { useApp } from '../../lib/store';
import { useFileLinks } from './FileLinks';
import '../../components/browser-settings.css';

export function browserIcon(action: unknown, size = 15): ReactNode {
  switch (action) {
    case 'read':
      return <BookOpenText size={size} />;
    case 'links':
      return <Link2 size={size} />;
    case 'screenshot':
      return <Camera size={size} />;
    case 'click':
      return <MousePointerClick size={size} />;
    case 'fill':
      return <TextCursorInput size={size} />;
    case 'type':
    case 'press':
      return <Keyboard size={size} />;
    case 'scroll':
      return <ArrowDownUp size={size} />;
    case 'back':
      return <ArrowLeft size={size} />;
    case 'forward':
      return <ArrowRight size={size} />;
    case 'wait':
      return <Hourglass size={size} />;
    case 'close':
      return <XCircle size={size} />;
    default:
      return <Globe size={size} />;
  }
}

function AddressBar({ url, title }: { url: string; title: string }) {
  let host = url;
  let path = '';
  let secure = false;
  try {
    const u = new URL(url);
    host = u.hostname;
    path = `${u.pathname === '/' ? '' : u.pathname}${u.search}`;
    secure = u.protocol === 'https:';
  } catch {
    /* not a URL: show as is */
  }
  return (
    <div className="bcard__bar" title={title || url}>
      {secure ? <Lock size={13} className="bcard__lock" data-secure="true" aria-label="Secure (https)" /> : <LockOpen size={13} className="bcard__lock" data-secure="false" aria-label="Not secure (http)" />}
      <span className="bcard__url truncate mono">
        <span className="bcard__host">{host}</span>
        <span className="bcard__path">{path}</span>
      </span>
      {title && <span className="muted tiny truncate" style={{ maxWidth: '40%' }}>{title}</span>}
    </div>
  );
}

function ShowButton() {
  const links = useFileLinks();
  const toast = useApp((s) => s.toast);
  if (!links) return null;
  const show = () => {
    void call('browser.show', { sessionId: links.sessionId })
      .then((ok) => {
        if (!ok) toast('info', 'The browser is closed', 'It opens again the next time the agent uses it.');
      })
      .catch((err) => toast('danger', 'Could not show the browser', errorMessage(err)));
  };
  return (
    <Button size="sm" variant="ghost" onClick={show} data-testid="browser-show">
      <Eye size={14} /> Show browser
    </Button>
  );
}

/**
 * The body of a browser card. `screenshots` and `output` are rendered by ToolCard (they need its private helpers).
 */
export function BrowserBody({ tool, screenshots, output }: { tool: ToolItem; screenshots: ReactNode; output: ReactNode }) {
  const m = tool.meta ?? {};
  const url = typeof m.url === 'string' ? m.url : typeof tool.args.url === 'string' && tool.args.action === 'open' ? tool.args.url : '';
  const title = typeof m.title === 'string' ? m.title : '';
  const blocked = typeof m.blockedSubmit === 'string' ? m.blockedSubmit : null;
  return (
    <div className="stack stack--tight" data-testid="browser-body">
      <div className="row">
        <div className="grow" style={{ minWidth: 0 }}>
          {url && <AddressBar url={url} title={title} />}
        </div>
        {tool.args.action !== 'close' && <ShowButton />}
      </div>
      {blocked && (
        <div className="bcard__note" role="status">
          <ShieldAlert size={15} />
          <span>
            A form submit to <span className="mono">{blocked}</span> was stopped because it was not approved. The agent can ask again with “submit”.
          </span>
        </div>
      )}
      {screenshots}
      {output}
    </div>
  );
}
