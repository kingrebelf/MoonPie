/** Find inside a desktop session (UI-F06): one find entry per transcript item, for the shared find bar. */
import { argsText, filesInArgs, type FindEntry } from '@moonpie/ui/transcript-find';
import type { TranscriptItem } from '../../../shared/transcript';

export function desktopFindEntries(items: readonly TranscriptItem[]): FindEntry[] {
  return items.map((it): FindEntry => {
    switch (it.kind) {
      case 'user':
        return { id: it.id, role: 'user', text: it.text };
      case 'assistant':
        return { id: it.id, role: 'assistant', text: `${it.text}\n${it.thinking}` };
      case 'notice':
        return { id: it.id, role: 'notice', text: `${it.title}\n${it.detail}\n${it.hint ?? ''}` };
      case 'tool':
        return { id: it.id, role: 'tool', text: [it.name, it.summary, argsText(it.args), it.output || it.live].join('\n'), tools: [it.name], files: filesInArgs(it.args) };
    }
  });
}
