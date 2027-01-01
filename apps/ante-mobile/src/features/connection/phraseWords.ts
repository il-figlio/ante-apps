/**
 * The 256 words of the fingerprint phrase, sorted, lower-case, all distinct.
 * The index of a word IS the byte it stands for, so this list is part of the
 * protocol: the desktop (M-3) must copy it verbatim and never reorder, add or
 * remove a word. See fingerprintPhrase.ts for the algorithm.
 */
export const PHRASE_WORDS: readonly string[] = [
  "acorn", "amber", "anchor", "apple", "arrow", "aspen", "atlas", "bacon",
  "badge", "baker", "banjo", "basil", "beach", "beacon", "berry", "birch",
  "bison", "blade", "blaze", "bloom", "boat", "bolt", "bonus", "brass",
  "bread", "brick", "bridge", "brook", "bubble", "cabin", "cactus", "camel",
  "candle", "canoe", "canyon", "cargo", "carrot", "castle", "cedar", "cello",
  "chalk", "cherry", "chess", "cinder", "circus", "citrus", "clay", "cliff",
  "clock", "cloud", "clover", "cobalt", "cocoa", "comet", "coral", "cotton",
  "cove", "crane", "crater", "creek", "crown", "crystal", "cypress", "daisy",
  "dawn", "delta", "denim", "desert", "diamond", "dingo", "dolphin", "dragon",
  "dune", "eagle", "ember", "emerald", "engine", "fable", "falcon", "feather",
  "fennel", "fern", "ferry", "fiddle", "field", "finch", "fjord", "flame",
  "flint", "flute", "forest", "fossil", "fox", "frost", "galaxy", "garden",
  "garnet", "geyser", "ginger", "glacier", "globe", "goose", "granite", "grape",
  "gravel", "grove", "guitar", "harbor", "harvest", "hazel", "heron", "hill",
  "honey", "horizon", "hornet", "icicle", "igloo", "indigo", "iris", "island",
  "ivory", "jacket", "jade", "jaguar", "jasmine", "jelly", "jewel", "jungle",
  "kayak", "kelp", "kettle", "kite", "koala", "lagoon", "lantern", "lark",
  "laurel", "lava", "lemon", "lilac", "linen", "lion", "lotus", "lunar",
  "lynx", "magnet", "mango", "maple", "marble", "meadow", "melon", "mint",
  "mirror", "mist", "moose", "moss", "mountain", "mulberry", "nectar", "needle",
  "nickel", "noble", "nutmeg", "oak", "oasis", "ocean", "olive", "onyx",
  "opal", "orbit", "orchid", "otter", "oyster", "paddle", "palm", "panda",
  "paper", "parrot", "peach", "pearl", "pebble", "pepper", "pigeon", "pillow",
  "pine", "planet", "plum", "polar", "pond", "poppy", "prairie", "prism",
  "pumpkin", "quail", "quartz", "quill", "rabbit", "radar", "rain", "raven",
  "reef", "ribbon", "river", "robin", "rocket", "rose", "ruby", "saddle",
  "saffron", "sage", "sailor", "salmon", "sand", "sapphire", "scarlet", "shadow",
  "shell", "silver", "sketch", "slate", "sloth", "smoke", "snow", "sparrow",
  "spice", "spruce", "squirrel", "star", "stone", "storm", "sugar", "summit",
  "sunset", "swan", "tango", "teal", "tide", "tiger", "timber", "topaz",
  "tulip", "tundra", "turtle", "umber", "valley", "velvet", "violet", "walnut",
  "whale", "willow", "winter", "wolf", "yarrow", "zebra", "zephyr", "zinc",
];
