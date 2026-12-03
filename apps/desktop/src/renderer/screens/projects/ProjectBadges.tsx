/** Small badges under a server project's name: network, sharing, MCP servers, sessions, size. */
import { FolderTree, MessagesSquare, Plug, Share2, TriangleAlert } from 'lucide-react';
import { Badge, Tooltip, formatBytes } from '@moonpie/ui';
import type { ServerProject } from '../../../shared/types';
import { NETWORK_ICON, NETWORK_INFO } from './ProjectSettingsDialog';

export function ProjectBadges({ project }: { project: ServerProject }) {
  const Net = project.network ? NETWORK_ICON[project.network] : null;
  return (
    <div className="prjhead__badges" data-testid="project-badges">
      {project.network && Net && (
        <Tooltip content={NETWORK_INFO[project.network].hint}>
          <Badge size="sm" icon={<Net size={11} />}>{NETWORK_INFO[project.network].label}</Badge>
        </Tooltip>
      )}
      {project.shared_with && project.shared_with.length > 0 && (
        <Tooltip content={`Also usable by the keys ${project.shared_with.join(', ')}`}>
          <Badge size="sm" icon={<Share2 size={11} />}>shared with {project.shared_with.length}</Badge>
        </Tooltip>
      )}
      {project.mcp_count ? <Badge size="sm" icon={<Plug size={11} />}>{project.mcp_count} MCP</Badge> : null}
      {project.session_count !== undefined && (
        <Badge size="sm" icon={<MessagesSquare size={11} />}>
          {project.session_count} {project.session_count === 1 ? 'session' : 'sessions'}
        </Badge>
      )}
      {project.file_count !== undefined && (
        <Badge size="sm" icon={<FolderTree size={11} />}>
          {project.file_count} files{project.size_bytes !== undefined ? ` · ${formatBytes(project.size_bytes)}` : ''}
        </Badge>
      )}
      {project.over_quota && (
        <Tooltip content="Over the project's size or file limit: writes and commands are refused until files are removed.">
          <Badge size="sm" tone="danger" icon={<TriangleAlert size={11} />}>over quota</Badge>
        </Tooltip>
      )}
    </div>
  );
}
