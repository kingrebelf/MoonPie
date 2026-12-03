/** Find inside an agent session (UI-F06): one find entry per block of the transcript (a message, a notice, an agent turn). */
import { argsText, filesInArgs, type FindEntry } from '@moonpie/ui/transcript-find';
import type { Block } from './reduce';

export function agentFindEntries(blocks: readonly Block[]): FindEntry[] {
  return blocks.map((b): FindEntry => {
    if (b.kind === 'user') return { id: b.id, role: 'user', text: b.text };
    if (b.kind === 'notice') return { id: b.id, role: 'notice', text: `${b.title}\n${b.text}` };
    const text: string[] = [];
    const tools: string[] = [];
    const files: string[] = [];
    for (const p of b.parts) {
      if (p.kind === 'assistant') {
        text.push(p.text, p.thinking);
        continue;
      }
      tools.push(p.name);
      files.push(...filesInArgs(p.args));
      text.push(p.name, p.summary, argsText(p.args), p.output ?? p.live, p.subagent?.description ?? '', p.subagent?.report ?? '', p.question?.question ?? '');
    }
    return { id: b.id, role: 'assistant', text: text.filter(Boolean).join('\n'), tools: [...new Set(tools)], files: [...new Set(files)] };
  });
}
