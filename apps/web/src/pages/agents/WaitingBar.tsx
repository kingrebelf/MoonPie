/** "Waiting for you": the bar over a session when a request waits whose card is not on screen (UI-06, SessionPage.tsx). */
import clsx from 'clsx';
import { motion } from 'motion/react';
import { ArrowDown } from 'lucide-react';
import { Button, IconButton, IconShield } from '@moonpie/ui';
import type { AgentPermissionRequest, PermissionAnswer } from '../../api';
import type { waitingBar } from './lib/waiting';

export function WaitingBar({ bar, canControl, answering, onAnswer, onShow }: {
  bar: NonNullable<ReturnType<typeof waitingBar>>;
  canControl: boolean;
  /** An answer is on its way: the quick buttons wait. */
  answering: boolean;
  onAnswer: (request: AgentPermissionRequest, body: PermissionAnswer) => void;
  onShow: (id: string) => void;
}) {
  return (
    <motion.div className="ag-permbar" role="alert" data-testid="agents-waiting-bar" data-kind={bar.item.kind} initial={{ y: -20, opacity: 0 }} animate={{ y: 0, opacity: 1 }} exit={{ y: -20, opacity: 0 }} transition={{ type: 'spring', stiffness: 420, damping: 30 }}>
      <IconShield size={18} />
      <span className="ag-permbar__text mp-truncate">
        <strong>Waiting for you:</strong>{' '}
        {bar.item.kind === 'permission' ? <code className="mp-mono">{bar.item.summary}</code> : bar.item.kind === 'plan' ? 'a plan to approve' : <>a question: {bar.item.summary}</>}
        {bar.more > 0 && <span className="mp-dim"> (+{bar.more} more)</span>}
      </span>
      {bar.item.kind === 'permission' && bar.item.risk && !bar.quick && (
        <span className={clsx('ag-risk', `ag-risk--${bar.item.risk.level}`)} data-testid="agents-waiting-risk">{bar.item.risk.label}</span>
      )}
      {canControl && bar.quick && bar.item.request && (
        <>
          <Button size="sm" variant="primary" disabled={answering} onClick={() => bar.item.request && onAnswer(bar.item.request, { decision: 'allow_once' })}>Allow once</Button>
          <Button size="sm" variant="ghost" disabled={answering} onClick={() => bar.item.request && onAnswer(bar.item.request, { decision: 'deny' })}>Deny</Button>
        </>
      )}
      {bar.quick ? (
        <IconButton size="sm" label="Show the request" onClick={() => onShow(bar.item.id)}><ArrowDown size={15} /></IconButton>
      ) : (
        <Button size="sm" variant={bar.item.kind === 'permission' ? 'primary' : 'outline'} onClick={() => onShow(bar.item.id)} data-testid="agents-waiting-show">{bar.item.kind === 'permission' ? 'Review' : 'Show'}</Button>
      )}
    </motion.div>
  );
}
