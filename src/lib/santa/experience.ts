/** Shared, provider-independent conversation rules. No personal data is persisted here. */
export type ParentSetup = {
  name: string;
  age: string;
  approvedGift: string;
  notes: string;
  language: "en";
};
export type Gift = {
  category: string;
  description: string;
  colours: string[];
  features: string[];
  confidence: number;
  visual: string;
  parentApproved: boolean;
  surprise: boolean;
};
export const GREETING =
  "Ho, ho, ho! Merry Christmas! I'm so glad you came to visit me. What would you like for Christmas this year?";
export const CLOSING =
  "What a lovely visit! Let's peek into the workshop. Christmas wishes are wonderful, but gifts are always a surprise.";
export const FILLERS = [
  "It's quite all right to just listen. One of my elves put a bow on his own hat this morning!",
  "Do you know what Rudolph likes to eat? Crunchy carrots are a favourite!",
  "Mrs. Claus has been baking Christmas cookies. The whole kitchen smells of cinnamon.",
  "The elves tried wrapping a teddy bear, but its fluffy ears kept popping out. Ho, ho, ho!",
  "Have you been enjoying the winter weather? I love watching snowflakes drift past the workshop.",
  "A little reindeer practised landing so gently today that not one bell jingled!",
  "You can tell me a wish whenever you're ready. We can also enjoy a quiet Christmas moment together.",
  "The workshop has a tiny ladder just for hanging the star on our Christmas tree.",
  "Would you like a reindeer joke? What do reindeer hang on their trees? Horn-aments!",
  "An elf painted a toy train bright blue today. It looked like a little piece of the winter sky.",
  "My mittens are drying beside the fire. Even Santa gets chilly fingers sometimes!",
  "The elves are humming while they tie ribbons. Every bow is a little different.",
] as const;

export function surpriseGift(): Gift {
  return {
    category: "surprise",
    description: "A wrapped surprise present",
    colours: [],
    features: [],
    confidence: 0,
    visual:
      "A fully wrapped, plausibly sized present in festive paper with a ribbon and bow; contents completely hidden",
    parentApproved: false,
    surprise: true,
  };
}

const subjects: [RegExp, string, string][] = [
  [/\bdragons?\b/i, "dragon", "friendly colourful toy dragon"],
  [/\bzombies?\b/i, "zombie", "silly smiling cartoon zombie toy"],
  [/\bbones?\b/i, "bones", "educational model bones assembly kit"],
  [/\bskeletons?\b/i, "skeleton", "friendly educational skeleton model"],
  [/\bmonsters?\b/i, "monster", "colourful plush monster"],
  [/\bspiders?\b/i, "spider", "friendly toy spider"],
  [/\bdinosaurs?\b/i, "dinosaur", "playful dinosaur model"],
  [/\bghosts?\b/i, "ghost", "smiling cartoon ghost toy"],
  [/\b(bike|bicycle)\b/i, "bicycle", "toy-sized model bicycle"],
  [
    /\b(tablet|computer|console|xbox|playstation|nintendo)\b/i,
    "game",
    "cheerful unbranded toy-scale game or computer set",
  ],
  [
    /\b(skates|skateboard|scooter|skis)\b/i,
    "sport",
    "bright child-sized sports equipment with protective gear",
  ],
  [/\b(paints|crayons|markers|art kit)\b/i, "art", "colourful child-friendly art materials set"],
  [
    /\b(train|car|truck|tractor|plane|rocket|robot|doll|teddy|bear|puppy|kitten|unicorn|lego|blocks|book|puzzle|ball|guitar)\b/i,
    "toy",
    "cheerful child-friendly toy",
  ],
];

/** Conservative allowlist: only known subjects/colours reach image providers, never free text. */
export function identifyGift(text: string, approved = false): Gift | null {
  if (/\b(gun|bomb|knife|weapon|blood|gore|nude|porn|kill|suicide)\b/i.test(text))
    return surpriseGift();
  if (!approved && !/\b(want|wish|like|please|excited|hope)\b|^(a|an|some)\s/i.test(text.trim()))
    return null;
  const found = subjects.filter(([pattern]) => pattern.test(text));
  if (found.length !== 1) return null;
  const [pattern, category, visual] = found[0]!;
  const subject = text.match(pattern)![0].toLowerCase();
  const colours = [
    ...new Set(
      text
        .toLowerCase()
        .match(/\b(red|blue|green|yellow|pink|purple|orange|white|black|gold|silver)\b/g) ?? [],
    ),
  ];
  const features = [
    ...new Set(
      text
        .toLowerCase()
        .match(/\b(wings|wheels|sparkly|glowing|remote control|small|large|soft|fluffy)\b/g) ?? [],
    ),
  ];
  return {
    category,
    description: `${colours.join(" ")} ${subject}`.trim(),
    colours,
    features,
    confidence: approved ? 1 : 0.9,
    visual: `${category === "toy" ? `${visual} ${subject}` : visual}${features.length ? `, with ${features.join(", ")}` : ""}`,
    parentApproved: approved,
    surprise: false,
  };
}

export function workshopPrompt(gift: Gift): string {
  return `Warm magical cinematic North Pole workshop, landscape 16:9. Cheerful friendly elves at a wooden toy-making bench, Christmas decorations, warm lighting and craft materials. Focal point: ${gift.visual}. Colours: ${gift.colours.join(", ") || "festive"}. No children, names, personal details or lettering. Whimsical, non-threatening, suitable for young children. No blood, gore, realistic violence, threatening expressions or adult content.`;
}

export type Readiness = {
  listening: boolean;
  childSpeaking: boolean;
  processing: boolean;
  santaSpeaking: boolean;
  generating: boolean;
  micAvailable: boolean;
  ending: boolean;
};
/** The mic may restart on no-speech without restarting the quiet allowance. */
export class SilenceClock {
  private readySince: number | null = null;
  constructor(readonly thresholdMs = 6000) {}
  reset() {
    this.readySince = null;
  }
  update(now: number, state: Readiness): boolean {
    if (
      !state.listening ||
      state.childSpeaking ||
      state.processing ||
      state.santaSpeaking ||
      state.generating ||
      !state.micAvailable ||
      state.ending
    ) {
      this.reset();
      return false;
    }
    this.readySince ??= now;
    if (now - this.readySince < this.thresholdMs) return false;
    this.reset();
    return true;
  }
}

export function conversationPhase(
  startedAt: number | null,
  now: number,
  duration = 180,
  conclusion = 150,
) {
  const elapsed = startedAt === null ? 0 : Math.max(0, (now - startedAt) / 1000);
  return {
    elapsed,
    remaining: Math.max(0, duration - elapsed),
    ending: elapsed >= conclusion,
    ended: elapsed >= duration,
  };
}

export function contribution(priceCents: number, experiences: number, costCents: number) {
  return {
    feeCents: Math.round(priceCents * 0.029 + 30),
    contributionCents: priceCents - Math.round(priceCents * 0.029 + 30) - experiences * costCents,
  };
}
