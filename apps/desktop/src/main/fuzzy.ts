/** Subsequence match with bonuses for word starts and runs. Higher is better; -1 = no match. */
export function fuzzyScore(query: string, text: string): number {
  if (!query) return 0;
  const q = query.toLowerCase();
  const t = text.toLowerCase();
  let score = 0;
  let ti = 0;
  let run = 0;
  for (let qi = 0; qi < q.length; qi++) {
    const c = q[qi]!;
    const found = t.indexOf(c, ti);
    if (found < 0) return -1;
    const boundary = found === 0 || /[\\/._\- ]/.test(t[found - 1]!);
    run = found === ti ? run + 1 : 0;
    score += 1 + (boundary ? 6 : 0) + run * 3 - Math.min(4, found - ti) * 0.25;
    ti = found + 1;
  }
  const base = t.slice(Math.max(t.lastIndexOf('/'), t.lastIndexOf('\\')) + 1);
  if (base.startsWith(q)) score += 12;
  else if (base.includes(q)) score += 6;
  return score - text.length * 0.01;
}

export function fuzzyRank(query: string, items: string[], limit: number): string[] {
  if (!query) return items.slice(0, limit);
  return items
    .map((item) => ({ item, score: fuzzyScore(query, item) }))
    .filter((r) => r.score >= 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((r) => r.item);
}
