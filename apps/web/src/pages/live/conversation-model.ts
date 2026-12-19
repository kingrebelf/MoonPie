/** Max's 35B computer model fills a 32 GB card. Keep room for the voice worker
 * even when other jobs leave only one card available. Respect the model allow-list. */
export function conversationModel(active: string | null | undefined, models: readonly { id: string; capabilities: { chat: boolean } }[]): string {
  const chat = models.filter((m) => m.capabilities.chat).map((m) => m.id);
  if (active === 'qwen4-35b-a3b-computer') {
    const compact = ['gemma-4-e4b', 'gemma-4-e2b'].find((id) => chat.includes(id));
    if (compact) return compact;
  }
  if (active && (!models.length || chat.includes(active))) return active;
  return chat[0] ?? 'default';
}
