import northPole from "./north-pole-notes.json";

export type Note = { keywords: string[]; fact: string };
export type Turn = { role: "user" | "assistant"; content: string };

// Private family files are deliberately excluded from both server and browser bundles.
export const notes: Note[] = [...(northPole as Note[])];

export function tokens(text: string): Set<string> {
  return new Set(text.toLowerCase().match(/[a-z0-9]+/g) ?? []);
}

const subset = (a: Set<string>, b: Set<string>) => a.size > 0 && [...a].every((t) => b.has(t));

/** Up to three notes, direct keyword matches weighted 3x over the previous turn. */
export function retrieve(turn: string, previousTurn: string, all: Note[] = notes): Note[] {
  const current = tokens(turn);
  const previous = tokens(previousTurn);
  const matches: { score: number; note: Note }[] = [];
  for (const note of all) {
    const direct = note.keywords.filter((k) => subset(tokens(k), current)).length;
    const earlier = note.keywords.filter((k) => subset(tokens(k), previous)).length;
    if (direct || earlier) matches.push({ score: 3 * direct + earlier, note });
  }
  return matches.sort((a, b) => b.score - a.score).slice(0, 3).map((m) => m.note);
}

const has = (set: Set<string>, words: string[]) => words.some((w) => set.has(w));

/** Rule-based Santa used when the AI model can't be reached. */
export function storybook(turn: string, history: Turn[], facts: Note[]): string {
  const said = tokens(turn);
  const lower = turn.toLowerCase();
  if (/\b(?:are you (?:the )?real(?: santa)?|is this (?:a )?pretend)\b/.test(lower))
    return "This is a pretend call, and I'm playing Santa. We can still have a bit of Christmas fun!";
  if (/\b(?:i am scared|i'm scared|hurt me|in danger|kill|suicide|sexual|abuse|secret from)\b/.test(lower))
    return "I'm glad you spoke up. Please tell a trusted grown-up who's with you so they can help.";
  if (has(said, ["bye", "goodbye"])) return "Ho, ho, ho! Merry Christmas, and thanks for calling!";
  if (has(said, ["thank", "thanks"]))
    return "You're very welcome! What are you looking forward to most about Christmas?";
  for (const earlier of [...history].reverse()) {
    if (earlier.role !== "user") continue;
    const wish = /\bi (?:want|would like|wish for|hope to get)\s+(.{1,65})/i.exec(earlier.content);
    if (wish?.[1] && has(said, ["remember", "said", "wish"]) && has(said, ["my", "i"])) {
      const name = (wish[1].split(/[.!?\n]/)[0] ?? "").trim();
      if (/^[a-zA-Z0-9][a-zA-Z0-9 ,'-]{0,64}$/.test(name)) return `You mentioned ${name}. Ho, ho, ho, I heard you!`;
    }
  }
  const first = facts[0];
  if (first && has(said, ["what", "why", "how", "where", "who", "can", "tell", "does", "did"])) return first.fact;
  if (has(said, ["want", "wish", "christmas", "like", "please"]) || /^(?:a|an|some)\s/.test(lower))
    return "Ho, ho, ho! I'll keep that wish in mind. What would be the most fun part about it?";
  if (has(said, ["yes", "yeah", "yep", "sure"])) return "Wonderful! Tell Santa a little more about it.";
  return "Ho, ho, ho! Tell me a little more, or ask me about the reindeer, the elves, or my sleigh.";
}
