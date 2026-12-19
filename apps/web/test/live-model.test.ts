import { expect, it } from 'vitest';
import { conversationModel } from '../src/pages/live/conversation-model';

const large = 'qwen4-35b-a3b-computer';
const chat = (id: string) => ({ id, capabilities: { chat: true } });
const embedding = { id: 'embedding', capabilities: { chat: false } };

it('leaves room for speech on a single GPU with the 35B server default', () => {
  expect(conversationModel(large, [chat(large), chat('gemma-4-e2b'), chat('gemma-4-e4b')])).toBe('gemma-4-e4b');
  expect(conversationModel(large, [chat(large), chat('gemma-4-e2b')])).toBe('gemma-4-e2b');
});
it('respects other defaults, unavailable models and restricted accounts', () => {
  expect(conversationModel('other', [chat('gemma-4-e4b'), chat('other')])).toBe('other');
  expect(conversationModel(large, [embedding, chat(large)])).toBe(large);
  expect(conversationModel(large, [embedding, chat('allowed')])).toBe('allowed');
  expect(conversationModel(undefined, [embedding, chat('allowed')])).toBe('allowed');
  expect(conversationModel(large, [])).toBe(large);
});
