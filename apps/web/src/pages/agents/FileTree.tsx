/**
 * Project file tree: collapsible folders, type icons, filter box, arrow-key navigation (WAI-ARIA tree pattern).
 * The server sends the tree a few levels deep; a folder that arrives without `children` is loaded when it is opened.
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import clsx from 'clsx';
import { ChevronRight, ChevronsDownUp, ChevronsUpDown, Search } from 'lucide-react';
import { IconButton, Input, Spinner, formatBytes } from '@moonpie/ui';
import type { FileNode } from '../../api';
import { FileGlyph } from './shared';

interface Row {
  node: FileNode;
  depth: number;
  open: boolean;
  parent: string | null;
}

function allDirs(nodes: readonly FileNode[], out: string[] = []): string[] {
  for (const n of nodes) {
    if (n.type === 'dir') {
      out.push(n.path);
      if (n.children) allDirs(n.children, out);
    }
  }
  return out;
}

function filterTree(nodes: readonly FileNode[], q: string): FileNode[] {
  const out: FileNode[] = [];
  for (const n of nodes) {
    if (n.type === 'dir') {
      const kids = filterTree(n.children ?? [], q);
      if (kids.length > 0) out.push({ ...n, children: kids });
    } else if (n.path.toLowerCase().includes(q)) out.push(n);
  }
  return out;
}

export interface FileTreeProps {
  nodes: readonly FileNode[];
  selected: string | null;
  onSelect: (path: string) => void;
  /** Called when a folder whose contents are not loaded yet is opened. */
  onLoad?: (path: string) => void;
  /** Folders being loaded right now. */
  loading?: ReadonlySet<string>;
  /** Folders that could not be loaded, with why (shown with a retry instead of looking empty). */
  failed?: ReadonlyMap<string, string>;
  onRetry?: (path: string) => void;
}

export const FileTree = memo(function FileTree({ nodes, selected, onSelect, onLoad, loading, failed, onRetry }: FileTreeProps) {
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set(nodes.filter((n) => n.type === 'dir').map((n) => n.path)));
  const [query, setQuery] = useState('');
  const [focus, setFocus] = useState<string | null>(selected);
  const listRef = useRef<HTMLDivElement>(null);
  const q = query.trim().toLowerCase();

  // Reveal the selected file when it changes from outside (a link, the first auto-pick).
  useEffect(() => {
    if (!selected) return;
    setExpanded((prev) => {
      const next = new Set(prev);
      const parts = selected.split('/');
      for (let i = 1; i < parts.length; i++) next.add(parts.slice(0, i).join('/'));
      return next.size === prev.size ? prev : next;
    });
  }, [selected]);

  // Ask for the contents of open folders that came without them (deeper than the server's listing depth).
  useEffect(() => {
    if (!onLoad) return;
    const walk = (list: readonly FileNode[]): void => {
      for (const n of list) {
        if (n.type !== 'dir' || !expanded.has(n.path)) continue;
        if (n.children) walk(n.children);
        else onLoad(n.path);
      }
    };
    walk(nodes);
  }, [nodes, expanded, onLoad]);

  const rows = useMemo(() => {
    const out: Row[] = [];
    const walk = (list: readonly FileNode[], depth: number, parent: string | null): void => {
      for (const node of list) {
        const open = node.type === 'dir' && (q !== '' || expanded.has(node.path));
        out.push({ node, depth, open, parent });
        if (open && node.children) walk(node.children, depth + 1, node.path);
      }
    };
    walk(q ? filterTree(nodes, q) : nodes, 0, null);
    return out;
  }, [nodes, expanded, q]);

  const toggle = useCallback((path: string, open?: boolean) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (open ?? !next.has(path)) next.add(path);
      else next.delete(path);
      return next;
    });
  }, []);

  const focusRow = (path: string): void => {
    setFocus(path);
    requestAnimationFrame(() => listRef.current?.querySelector<HTMLElement>(`[data-path="${CSS.escape(path)}"]`)?.focus());
  };

  const onKey = (e: KeyboardEvent<HTMLDivElement>): void => {
    const i = rows.findIndex((r) => r.node.path === focus);
    const row = rows[i];
    const go = (r: Row | undefined): void => {
      if (r) focusRow(r.node.path);
    };
    switch (e.key) {
      case 'ArrowDown': go(rows[Math.min(rows.length - 1, i + 1)]); break;
      case 'ArrowUp': go(rows[Math.max(0, i - 1)]); break;
      case 'Home': go(rows[0]); break;
      case 'End': go(rows[rows.length - 1]); break;
      case 'ArrowRight':
        if (!row) return;
        if (row.node.type === 'dir' && !row.open) toggle(row.node.path, true);
        else if (row.node.type === 'dir') go(rows[i + 1]);
        break;
      case 'ArrowLeft':
        if (!row) return;
        if (row.node.type === 'dir' && row.open && !q) toggle(row.node.path, false);
        else if (row.parent) focusRow(row.parent);
        break;
      case 'Enter':
      case ' ':
        if (!row) return;
        if (row.node.type === 'dir') toggle(row.node.path);
        else onSelect(row.node.path);
        break;
      default:
        return;
    }
    e.preventDefault();
  };

  const tabbable = rows.some((r) => r.node.path === focus) ? focus : rows[0]?.node.path ?? null;
  const dirs = useMemo(() => allDirs(nodes), [nodes]);
  const anyOpen = expanded.size > 0;

  return (
    <div className="ag-tree">
      <div className="ag-tree__head">
        <Input size="sm" type="search" className="mp-grow" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Find a file" aria-label="Find a file" prefix={<Search size={14} />} />
        <IconButton size="sm" label={anyOpen ? 'Collapse all folders' : 'Expand all folders'} onClick={() => setExpanded(anyOpen ? new Set() : new Set(dirs))}>
          {anyOpen ? <ChevronsDownUp size={15} /> : <ChevronsUpDown size={15} />}
        </IconButton>
      </div>
      <div className="ag-tree__list" role="tree" aria-label="Project files" ref={listRef} onKeyDown={onKey}>
        {rows.length === 0 && <p className="ag-tree__none">{q ? `No file matches "${query}" in the folders opened so far.` : 'This project has no files yet. Upload a zip, or let an agent write some.'}</p>}
        {rows.map(({ node, depth, open }) => {
          const isDir = node.type === 'dir';
          return (
            <div
              key={node.path}
              role="treeitem"
              aria-level={depth + 1}
              aria-selected={!isDir && node.path === selected}
              aria-expanded={isDir ? open : undefined}
              tabIndex={node.path === tabbable ? 0 : -1}
              data-path={node.path}
              className={clsx('ag-tree__row', !isDir && node.path === selected && 'is-selected')}
              style={{ paddingLeft: 8 + depth * 14 }}
              title={node.path}
              onFocus={() => setFocus(node.path)}
              onClick={() => {
                setFocus(node.path);
                if (isDir) toggle(node.path);
                else if (node.type === 'file') onSelect(node.path);
              }}
            >
              <ChevronRight size={13} className={clsx('ag-tree__chev', isDir && open && 'is-open', !isDir && 'is-hidden')} aria-hidden />
              <FileGlyph name={node.name} dir={isDir} open={open} />
              <span className="ag-tree__name mp-truncate">{node.name}</span>
              <span className="ag-tree__size mp-num">{isDir ? (loading?.has(node.path) ? <Spinner size={11} /> : node.children ? `${node.children.length}${node.truncated ? '+' : ''}` : failed?.has(node.path) ? (
                <button
                  type="button" className="ag-tree__retry" title={failed.get(node.path)} data-testid="agents-tree-retry"
                  onClick={(e) => { e.stopPropagation(); onRetry?.(node.path); }}
                >Could not load: retry</button>
              ) : '') : node.type === 'symlink' ? 'link' : formatBytes(node.size, 0)}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
});

/** First file worth showing: a README at the root, else the first file anywhere. */
export function defaultFile(nodes: readonly FileNode[]): string | null {
  const readme = nodes.find((n) => n.type === 'file' && /^readme\.md$/i.test(n.name)) ?? nodes.find((n) => n.type === 'file' && /^(index|moonpie)\.md$/i.test(n.name));
  if (readme) return readme.path;
  const first = (list: readonly FileNode[]): string | null => {
    for (const n of list) if (n.type === 'file') return n.path;
    for (const n of list) {
      const hit = n.children ? first(n.children) : null;
      if (hit) return hit;
    }
    return null;
  };
  return first(nodes);
}
