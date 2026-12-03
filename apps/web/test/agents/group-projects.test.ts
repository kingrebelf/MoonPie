import { describe, expect, it } from 'vitest';
import { groupProjects } from '../../src/pages/agents/lib/groupProjects';
import type { AgentSession, Fleet, Project } from '../../src/api/types';

const project = (id: string): Project => ({ id, name: id } as Project);
const fleet = (id: string, projectId: string | null, taskProjects: (string | null)[]): Fleet =>
  ({ id, name: `fleet ${id}`, project_id: projectId, tasks: taskProjects.map((project_id, index) => ({ id: `t${index}`, index, project_id })) } as unknown as Fleet);
const session = (project_id: string, fleet_id: string | null): AgentSession => ({ project_id, fleet_id } as AgentSession);
const shape = (entries: ReturnType<typeof groupProjects>): unknown[] => entries.map((e) => (e.kind === 'project' ? e.project.id : { [e.id]: e.projects.map((p) => p.id) }));

describe('groupProjects', () => {
  it('folds the projects of a project-per-task fleet into one entry, where the first one stood', () => {
    const projects = ['a', 't1', 'b', 't2', 't3'].map(project);
    const entries = groupProjects(projects, [fleet('f', null, ['t1', 't2', 't3', null])], []);
    expect(shape(entries)).toEqual(['a', { f: ['t1', 't2', 't3'] }, 'b']);
    expect(entries[1]).toMatchObject({ kind: 'fleet', name: 'fleet f' });
  });

  it('leaves the shared project of a fleet, and a fleet with a single project, alone', () => {
    const projects = ['shared', 'solo'].map(project);
    expect(shape(groupProjects(projects, [fleet('f1', 'shared', ['shared', 'shared']), fleet('f2', null, ['solo'])], []))).toEqual(['shared', 'solo']);
  });

  it('groups only what is in the list (search and trash give a subset)', () => {
    expect(shape(groupProjects([project('t1')], [fleet('f', null, ['t1', 't2'])], []))).toEqual(['t1']);
  });

  it('falls back to the sessions when the fleet is gone', () => {
    const projects = ['x', 'y', 'mixed', 'plain'].map(project);
    const sessions = [session('x', 'gone'), session('y', 'gone'), session('mixed', 'gone'), session('mixed', null), session('plain', null)];
    const entries = groupProjects(projects, [], sessions);
    expect(shape(entries)).toEqual([{ gone: ['x', 'y'] }, 'mixed', 'plain']);
    expect(entries[0]).toMatchObject({ fleet: null, name: 'A removed fleet' });
  });
});
