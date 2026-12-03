/**
 * A fleet started with "a project per task" creates one project for each task. Shown one card each, a 40-task
 * fleet buries the projects a person made by hand. This folds them: the projects of one such fleet become one
 * entry of the grid, with the projects inside.
 *
 * What links them: `Fleet.project_id === null` and `Fleet.tasks[].project_id`. When the fleet itself is gone
 * (deleted, or past its retention), the sessions still carry `fleet_id`: a project all of whose sessions belong
 * to the same fleet, which shares that fleet with at least one other project, is grouped under "a removed fleet".
 * A fleet with a single project is not worth a group: that project stays an ordinary card.
 */
import type { AgentSession, Fleet, Project } from '../../../api';

export interface ProjectGroup {
  kind: 'fleet';
  /** The fleet id. */
  id: string;
  /** The fleet, or null when it no longer exists. */
  fleet: Fleet | null;
  name: string;
  projects: Project[];
}
export type ProjectEntry = { kind: 'project'; project: Project } | ProjectGroup;

export function fleetOfProjects(fleets: readonly Fleet[], sessions: readonly AgentSession[]): Map<string, { id: string; fleet: Fleet | null }> {
  const owner = new Map<string, { id: string; fleet: Fleet | null }>();
  for (const fleet of fleets) {
    if (fleet.project_id !== null) continue;
    for (const task of fleet.tasks) if (task.project_id) owner.set(task.project_id, { id: fleet.id, fleet });
  }
  // Projects of fleets that no longer exist: every session of the project names the same fleet.
  const known = new Map(fleets.map((f) => [f.id, f]));
  const bySession = new Map<string, string | null>();
  for (const s of sessions) {
    const seen = bySession.get(s.project_id);
    if (seen === undefined) bySession.set(s.project_id, s.fleet_id);
    else if (seen !== s.fleet_id) bySession.set(s.project_id, null);
  }
  for (const [projectId, fleetId] of bySession) {
    if (!fleetId || owner.has(projectId) || known.has(fleetId)) continue;
    owner.set(projectId, { id: fleetId, fleet: null });
  }
  return owner;
}

/** Fold `projects` (already filtered and sorted) into entries; a group sits where its first project was. */
export function groupProjects(projects: readonly Project[], fleets: readonly Fleet[], sessions: readonly AgentSession[]): ProjectEntry[] {
  const owner = fleetOfProjects(fleets, sessions);
  const sizes = new Map<string, number>();
  for (const p of projects) {
    const o = owner.get(p.id);
    if (o) sizes.set(o.id, (sizes.get(o.id) ?? 0) + 1);
  }
  const groups = new Map<string, ProjectGroup>();
  const out: ProjectEntry[] = [];
  for (const project of projects) {
    const o = owner.get(project.id);
    if (!o || (sizes.get(o.id) ?? 0) < 2) {
      out.push({ kind: 'project', project });
      continue;
    }
    let group = groups.get(o.id);
    if (!group) {
      group = { kind: 'fleet', id: o.id, fleet: o.fleet, name: o.fleet?.name ?? 'A removed fleet', projects: [] };
      groups.set(o.id, group);
      out.push(group);
    }
    group.projects.push(project);
  }
  return out;
}
