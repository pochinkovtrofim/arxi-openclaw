import { expect, it } from "vitest";
import { applyMMRToHybridResults } from "./mmr.js";
import { prepareSimilarityText, preparedTextSimilarity } from "./tokenize.js";

it("tokenizes CJK in stable term order", () => {
  expect([...prepareSimilarityText("中文🙂今天").tokens]).toEqual([
    "中文",
    "今天",
    "中",
    "文",
    "今",
    "天",
  ]);
});

it("compares token sets and falls back to literal equality for empty token sets", () => {
  const similarity = (a: string, b: string) =>
    preparedTextSimilarity(prepareSimilarityText(a), prepareSimilarityText(b));
  expect(similarity("a b", "b c")).toBeCloseTo(1 / 3);
  expect(similarity("Привет мир", "Доброе утро")).toBe(0);
  expect(similarity("🦞🦞", "🦞🦞")).toBe(1);
});

it.each([
  {
    name: "diversifies NFC-equivalent kana",
    rows: [
      [1, "が"],
      [0.98, "\u304b\u3099"],
      [0.94, "な"],
      [0.4, "garden compost schedule"],
    ],
    order: [0, 2, 1, 3],
  },
  {
    name: "keeps input order for equal relevance and diversity",
    rows: [
      [1, "alpha"],
      [1, "beta"],
      [1, "gamma"],
    ],
    order: [0, 1, 2],
  },
  {
    name: "retains mixed-script memories sharing an ASCII term",
    rows: [
      [1, "server Москва резервная копия"],
      [0.98, "server Берлин погода сегодня"],
      [0.9, "database connection pool"],
      [0.1, "garden compost schedule"],
    ],
    order: [0, 1, 2, 3],
  },
] satisfies { name: string; rows: [number, string][]; order: number[] }[])(
  "$name",
  ({ rows, order }) => {
    const input = rows.map(([score, snippet], index) => ({ path: String(index), score, snippet }));
    const result = applyMMRToHybridResults(input, 0.7);
    expect(result.map((item) => item.path)).toEqual(order.map(String));
    expect(result.map((item) => item.score)).toEqual(order.map((index) => rows[index]![0]));
    result.forEach((item, index) => expect(item).toBe(input[order[index]!]));
  },
);

it("orders like the string-set Jaccard reference", () => {
  let seed = 7;
  const next = () => (seed = (seed * 1103515245 + 12345) >>> 0) / 2 ** 32;
  const words = ["смета", "дом", "крыша", "окно", "meeting", "budget", "roof", "и", "в", "план"];
  const items = Array.from({ length: 60 }, (_, index) => ({
    path: `memory/${index}.md`,
    score: Math.round(next() * 20) / 20,
    snippet: Array.from(
      { length: 1 + Math.floor(next() * 8) },
      () => words[Math.floor(next() * words.length)],
    ).join(" "),
  }));
  // The pre-optimization greedy order over Set<string> tokens.
  const reference = (lambda: number) => {
    const relevance = (score: number) => {
      const scores = items.map((item) => item.score);
      const [min, max] = [Math.min(...scores), Math.max(...scores)];
      return max === min ? 1 : (score - min) / (max - min);
    };
    const remaining = new Set(items);
    const maxSimilarity = new Map(items.map((item) => [item, 0]));
    const order: string[] = [];
    while (remaining.size > 0) {
      let best: (typeof items)[number] | undefined;
      let bestScore = -Infinity;
      for (const item of remaining) {
        const value =
          lambda * relevance(item.score) - (1 - lambda) * (maxSimilarity.get(item) ?? 0);
        if (value > bestScore || (value === bestScore && item.score > (best?.score ?? -1))) {
          bestScore = value;
          best = item;
        }
      }
      if (!best) {
        break;
      }
      order.push(best.path);
      remaining.delete(best);
      for (const item of remaining) {
        const similarity = preparedTextSimilarity(
          prepareSimilarityText(item.snippet),
          prepareSimilarityText(best.snippet),
        );
        maxSimilarity.set(item, Math.max(maxSimilarity.get(item) ?? 0, similarity));
      }
    }
    return order;
  };
  for (const lambda of [0, 0.3, 0.7]) {
    expect(applyMMRToHybridResults(items, lambda).map((item) => item.path)).toEqual(
      reference(lambda),
    );
  }
});
