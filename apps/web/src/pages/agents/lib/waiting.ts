/**
 * What the session waits for from the person (permission prompts, questions, plans) and when the "Waiting for you"
 * bar shows: whenever the first of them is not on screen, including while a swarm worker's tab or the Messages tab
 * is open (their cards are not mounted there at all).
 */
import type { AgentPermissionRequest, AgentQuestion } from '../../../api';

export type RiskLevel = 'low' | 'medium' | 'high';

const RISK_TEXT: Record<AgentPermissionRequest['risk'], { level: RiskLevel; label: string }> = {
  read: { level: 'low', label: 'Reads' },
  write: { level: 'low', label: 'Changes files' },
  exec: { level: 'medium', label: 'Runs a command' },
  network: { level: 'medium', label: 'Uses the network' },
  computer: { level: 'high', label: 'Controls the computer' },
};

export function riskOf(request: Pick<AgentPermissionRequest, 'risk' | 'dangerous'>): { level: RiskLevel; label: string } {
  const base = RISK_TEXT[request.risk] ?? { level: 'medium' as RiskLevel, label: 'Needs approval' };
  return request.dangerous ? { level: 'high', label: `Dangerous: ${base.label.toLowerCase()}` } : base;
}

/** The risk shown for a permission request (a schedule is not a command: it runs later, by itself). */
export function permissionRisk(request: Pick<AgentPermissionRequest, 'risk' | 'dangerous' | 'tool'>): { level: RiskLevel; label: string } {
  return request.tool === 'schedule_task' && !request.dangerous ? { level: 'medium', label: 'Runs later by itself' } : riskOf(request);
}

export interface WaitingItem {
  kind: 'permission' | 'question' | 'plan';
  id: string;
  summary: string;
  /** Permission prompts only. */
  request?: AgentPermissionRequest;
  risk?: { level: RiskLevel; label: string };
}

export function waitingItems(pending: readonly AgentPermissionRequest[], questions: readonly AgentQuestion[]): WaitingItem[] {
  return [
    ...pending.map((p): WaitingItem => ({ kind: 'permission', id: p.id, summary: p.summary, request: p, risk: permissionRisk(p) })),
    ...questions.map((q): WaitingItem => {
      const plan = q.kind === 'plan';
      const first = q.question.split('\n').map((l) => l.trim()).find(Boolean) ?? '';
      return { kind: plan ? 'plan' : 'question', id: q.id, summary: plan ? 'a plan to approve' : first };
    }),
  ];
}

export interface WaitingBar {
  item: WaitingItem;
  /** How many more wait behind it. */
  more: number;
  /**
   * Allow / Deny right in the bar: only for a low-risk permission that did not match the danger list. Anything else
   * gets a single Review (or Show) button that brings the full card, with its risk, command and diff, into view.
   */
  quick: boolean;
}

/** The bar to show, or null: there is something waiting and its card is not mounted or not on screen. */
export function waitingBar(items: readonly WaitingItem[], cardsMounted: boolean, visibleIds: ReadonlySet<string>): WaitingBar | null {
  const item = items[0];
  if (!item) return null;
  if (cardsMounted && visibleIds.has(item.id)) return null;
  const quick = item.kind === 'permission' && !item.request?.dangerous && item.risk?.level === 'low';
  return { item, more: items.length - 1, quick };
}

/** What the tab title, favicon dot and (opted-in) notification say for each waiting item (UI-F01). */
export function attentionItems(items: readonly WaitingItem[], sessionId: string): { id: string; text: string }[] {
  return items.map((item) => ({
    id: `${sessionId}:${item.id}`,
    text: item.kind === 'permission' ? `Allow? ${item.summary}` : item.kind === 'plan' ? 'A plan waits for your approval' : `Question: ${item.summary}`,
  }));
}
