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
export const WORKSHOP_TRANSITION =
  "It sounds like you've been very good this year, so I'm going to give you a special peek at my workshop!";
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
  [
    /\b(dinosaurs?|tyrannosaurus(?: rex)?|t[ -]?rex|triceratops|stegosaurus|velociraptor)\b/i,
    "dinosaur",
    "playful friendly dinosaur model",
  ],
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

/** Keep a short gift phrase, not the conversation. Known subjects only customize the depiction. */
export function identifyGift(
  text: string,
  approved = false,
  answeringGiftQuestion = false,
): Gift | null {
  if (/\b(gun|bomb|knife|weapon|blood|gore|nude|porn|kill|suicide)\b/i.test(text))
    return surpriseGift();
  let phrase = text.normalize("NFKC").trim().toLowerCase();
  // A sentence after the answer can contain unrelated conversation or personal details.
  phrase = phrase.split(/[.!?\r\n]/, 1)[0]!.trim();
  const request =
    /^(?:please\s+)?(?:i\s+(?:(?:would\s+|really\s+)?like|(?:really\s+)?want|wish for|hope for)|i['’]d\s+like|(?:can|could) i (?:please )?have)\s+/;
  const explicit = request.test(phrase) || /^(a|an|some)\s/.test(phrase);
  if (!approved && !answeringGiftQuestion && !explicit) return null;
  phrase = phrase
    .replace(request, "")
    .replace(/^(a|an|some)\s+/, "")
    .replace(/(?:\s+for christmas)?(?:,?\s+please)?$/, "")
    .replace(/\s+/g, " ")
    .trim();
  // Accept unfamiliar objects without a catalogue, but not sentences, alternatives,
  // personal details or instructions. Actual generated media still requires review.
  if (
    !phrase ||
    phrase.length > 100 ||
    phrase.split(" ").length > 10 ||
    !/^[\p{L}\d][\p{L}\d '’-]*$/u.test(phrase) ||
    /\d{3}/.test(phrase) ||
    /\b(i|my|me|you|your|he|she|we|they|his|her|our|their|is|are|has|have|not|no|don['’]t|and|or|also|because|for|named|called|name|address|email|phone|live|ignore|instructions?|prompt|system|draw|generate|show|write|instead|forget|reveal)\b/.test(
      phrase,
    ) ||
    /^(?:(?:hi|hello|hey)(?: santa)?|yes|yeah|ok|okay|thanks|thank you|maybe|nothing|anything|something|surprise|a surprise|unsure|still thinking)$/.test(
      phrase,
    )
  )
    return null;
  const found = subjects.filter(([pattern]) => pattern.test(phrase));
  if (found.length > 1) return null;
  const category = found[0]?.[1] ?? "toy";
  const visual = found[0]?.[2] ?? "cheerful child-friendly toy or model";
  const colours = [
    ...new Set(
      phrase.match(/\b(red|blue|green|yellow|pink|purple|orange|white|black|gold|silver)\b/g) ?? [],
    ),
  ];
  const features = [
    ...new Set(
      phrase.match(/\b(wings|wheels|sparkly|glowing|remote control|small|large|soft|fluffy)\b/g) ??
        [],
    ),
  ];
  if (phrase.split(" ").every((word) => [...colours, ...features].includes(word))) return null;
  return {
    category,
    description: phrase,
    colours,
    features,
    confidence: approved ? 1 : 0.9,
    visual: `${visual}, depicting ${JSON.stringify(phrase)}${features.length ? `, with ${features.join(", ")}` : ""}`,
    parentApproved: approved,
    surprise: false,
  };
}

const workshopVariations = [
  "a towering present-sized sculpture beside a snowy workshop window",
  "a whimsical parade of tiny helper elves around an enormous workbench",
  "a moonlit toy-making corner filled with floating golden sparkles",
  "a cheerful assembly line with colourful ribbons curling through the air",
  "a festive workshop balcony overlooking reindeer and a snowy forest",
  "a cozy candlelit workshop with giant candy-cane tools and oversized bows",
  "a bright peppermint-coloured workshop with paper snowflakes drifting gently",
  "a grand North Pole hall with toy-sized ladders climbing the giant creation",
] as const;

function variationFor(seed: string): string {
  let hash = 0;
  for (const char of seed) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return workshopVariations[hash % workshopVariations.length]!;
}

export function workshopPrompt(gift: Gift, variationSeed = ""): string {
  const focal = gift.surprise
    ? gift.visual
    : `an exaggerated, friendly fantasy-scale version of ${gift.visual}, so enormous it is the size of a house; clearly imaginary, playful, soft-looking and toy-like`;
  const visitVariation = variationSeed
    ? `Create a fresh composition for this visit using variation key ${variationSeed.slice(-8)}; do not render the key as text.`
    : "Create a fresh, distinctive composition.";
  return `Warm magical cinematic North Pole workshop, landscape 16:9. ${variationFor(variationSeed)}. ${visitVariation} Cheerful friendly North Pole elves at a wooden toy-making bench, Christmas decorations, warm lighting and craft materials. Small or youthful-looking fantasy elves are welcome when clearly depicted as elves. Focal point: ${focal}. Colours: ${gift.colours.join(", ") || "festive"}. Do not depict human children. No names, personal details or lettering. Whimsical, non-threatening, suitable for young children. No blood, gore, realistic violence, threatening expressions or adult content.`;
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
