import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import type { ServiceStatus } from '@moonpie/shared';
import type { Paths } from '../config/paths.js';
import { SupervisedChild, type ChildSpec, type ChildState } from './child.js';

interface SupervisorEvents {
  /** Any child changed state. */
  state: [string, ChildState];
}

/**
 * Registry of supervised children. The LLM replica manager and the tunnel use it; the pool team's worker supervisor
 * registers model workers here too, so `/api/services` and shutdown see every child.
 */
export class Supervisor extends EventEmitter<SupervisorEvents> {
  private readonly children = new Map<string, SupervisedChild>();

  constructor(private readonly paths: Paths) {
    super();
  }

  /** Register a child (not started). Ids are unique. */
  add(spec: ChildSpec): SupervisedChild {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(spec.id)) throw new Error(`invalid child id: ${spec.id}`);
    if (this.children.has(spec.id)) throw new Error(`a child named ${spec.id} is already registered`);
    const child = new SupervisedChild(spec, join(this.paths.logs, `${spec.id}.log`), join(this.paths.state, `${spec.id}.pid`));
    child.on('state', (state) => this.emit('state', spec.id, state));
    this.children.set(spec.id, child);
    return child;
  }

  get(id: string): SupervisedChild | undefined {
    return this.children.get(id);
  }

  list(): ServiceStatus[] {
    return [...this.children.values()].map((child) => child.status());
  }

  /** Stop a child and forget it. */
  async remove(id: string): Promise<void> {
    const child = this.children.get(id);
    if (!child) return;
    await child.stop();
    // Two removals of one child may overlap; a child added under the same id meanwhile is not this one's to forget.
    if (this.children.get(id) === child) this.children.delete(id);
    child.dispose();
  }

  async stopAll(): Promise<void> {
    await Promise.all([...this.children.values()].map((child) => child.stop()));
  }
}
