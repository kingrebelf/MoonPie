import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AgentSession, AgentsInfo, AgentTranscript, Project } from '@moonpie/shared';
import { startAgentServer, startFakeLlm, waitFor, type AgentServer, type FakeLlm, type RecordedRequest } from './helpers.js';

const isChild = (request: RecordedRequest) => request.system.includes('running as a sub-agent');
const toolsOf = (request: RecordedRequest) => (request.body.tools ?? []).map((tool) => tool.function.name);
const results = (request: RecordedRequest) => request.body.messages.filter((message) => message.role === 'tool').map((message) => String(message.content));

describe('sub-agent profiles in server sessions (config.agents.sessions.profiles)', () => {
  let llm: FakeLlm;
  let server: AgentServer;
  let key: string;

  beforeAll(async () => {
    llm = await startFakeLlm();
    server = await startAgentServer({
      llmUrl: llm.url,
      agents: {
        sessions: {
          profiles: [
            { name: 'docs', description: 'Writes the docs.', model: 'test-model', tools: ['read', 'ls', 'write'], permission_mode: 'ask', system_prompt: 'DOCS-PROFILE-PROMPT', max_turns: 3 },
            { name: 'Coder', description: 'Replaced built-in coder.' },
          ],
        },
      } as never,
    });
    key = server.createKey({ name: 'profiles' }).key;
  });
  afterAll(async () => {
    await server.close();
    await llm.close();
  });

  it('lists the built-in and configured profiles in /api/agents/info, without their instructions', async () => {
    const info = (await server.call('/api/agents/info', { key })).json as AgentsInfo;
    expect(info.agent_profiles?.map((profile) => profile.name)).toEqual(['reviewer', 'researcher', 'coder', 'docs']);
    expect(info.agent_profiles?.find((profile) => profile.name === 'coder')?.description).toBe('Replaced built-in coder.');
    expect(info.agent_profiles?.find((profile) => profile.name === 'docs')).toEqual({
      name: 'docs', description: 'Writes the docs.', model: 'test-model', permission_mode: 'ask', tools: ['read', 'ls', 'write'], max_turns: 3,
    });
    expect(JSON.stringify(info)).not.toContain('DOCS-PROFILE-PROMPT');
  });

  it('runs the agent tool with a profile: allow-list, instructions and the read-only cap apply', async () => {
    const project = (await server.call('/api/projects', { key, body: { name: 'profiles' } })).json as Project;
    llm.responder = (request) => {
      if (!Array.isArray(request.body.tools) || request.body.tools.length === 0) return { content: 'Title' };
      const done = results(request);
      if (!isChild(request)) {
        if (done.length === 0) return { toolCalls: [{ name: 'agent', arguments: { prompt: 'Review the project and try to write a file.', profile: 'reviewer' } }] };
        if (done.length === 1) return { toolCalls: [{ name: 'agent', arguments: { prompt: 'List files.', profile: 'docs' } }] };
        return { content: `reports: ${done.join(' || ')}` };
      }
      if (request.system.includes('DOCS-PROFILE-PROMPT')) return { content: `docs tools: ${toolsOf(request).sort().join(',')}` };
      if (done.length === 0) return { toolCalls: [{ name: 'write', arguments: { path: 'sneaky.txt', content: 'x' } }] };
      return { content: `reviewer saw: ${done[0]}` };
    };
    const session = (await server.call(`/api/projects/${project.id}/sessions`, { key, body: { permission_mode: 'auto', prompt: 'go' } })).json as AgentSession;
    await waitFor(async () => ['finished', 'failed'].includes(((await server.call(`/api/sessions/${session.id}`, { key })).json as AgentSession).state), 20_000, 'session to finish');
    const transcript = (await server.call(`/api/sessions/${session.id}/transcript`, { key })).json as AgentTranscript;
    const final = String(transcript.messages.at(-1)?.content);
    // The reviewer is not offered `write`: the model's call is refused as an unknown tool.
    expect(final).toMatch(/reviewer saw: Unknown tool "write"/);
    // The docs profile only has its allow-list, and its instructions reached the sub-agent.
    expect(final).toContain('docs tools: ls,read,write');
  });
});
