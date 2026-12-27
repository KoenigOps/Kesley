'use strict';
/**
 * Questboard: the light rules. Pure data and small pure functions: no database, no Discord.
 *
 * The numbers come from the System Reference Document 5.2.1 (CC BY 4.0; the credit is CREDIT below and is shown
 * wherever the rules are shown: /quest rules, the character sheet's footer, the website page). "Light" means a fixed
 * choice was made wherever the SRD lets a player choose (skills, spells, the level 3 subclass, the fighting style, the
 * level 4 ability score improvement), and the parts that need a battle map, reactions or bookkeeping between turns were
 * left out.
 *
 * Never the game's trademarked name anywhere: the feature is called Questboard.
 */

// The attribution the SRD 5.2.1 asks for, word for word (its "Legal Information" page), and nothing more about its publisher.
const CREDIT = 'This work includes material from the System Reference Document 5.2.1 (“SRD 5.2.1”) by Wizards of the Coast LLC, available at https://www.dndbeyond.com/srd. The SRD 5.2.1 is licensed under the Creative Commons Attribution 4.0 International License, available at https://creativecommons.org/licenses/by/4.0/legalcode.';
const CREDIT_SHORT = 'Rules: SRD 5.2.1 by Wizards of the Coast LLC, CC BY 4.0 (see /quest rules)';

const MAX_LEVEL = 5;
const MAX_PLAYERS = 6;
const ABILITIES = ['str', 'dex', 'con', 'int', 'wis', 'cha'];
const ABILITY_NAMES = { str: 'Strength', dex: 'Dexterity', con: 'Constitution', int: 'Intelligence', wis: 'Wisdom', cha: 'Charisma' };
const ABILITY_SHORT = { str: 'STR', dex: 'DEX', con: 'CON', int: 'INT', wis: 'WIS', cha: 'CHA' };
const STANDARD_ARRAY = [15, 14, 13, 12, 10, 8];

const SKILLS = {
  acrobatics: { name: 'Acrobatics', ability: 'dex' },
  animal_handling: { name: 'Animal Handling', ability: 'wis' },
  arcana: { name: 'Arcana', ability: 'int' },
  athletics: { name: 'Athletics', ability: 'str' },
  deception: { name: 'Deception', ability: 'cha' },
  history: { name: 'History', ability: 'int' },
  insight: { name: 'Insight', ability: 'wis' },
  intimidation: { name: 'Intimidation', ability: 'cha' },
  investigation: { name: 'Investigation', ability: 'int' },
  medicine: { name: 'Medicine', ability: 'wis' },
  nature: { name: 'Nature', ability: 'int' },
  perception: { name: 'Perception', ability: 'wis' },
  performance: { name: 'Performance', ability: 'cha' },
  persuasion: { name: 'Persuasion', ability: 'cha' },
  religion: { name: 'Religion', ability: 'int' },
  sleight_of_hand: { name: 'Sleight of Hand', ability: 'dex' },
  stealth: { name: 'Stealth', ability: 'dex' },
  survival: { name: 'Survival', ability: 'wis' },
};

// Flavour only: shown on the card and told to the game master; no rules attached.
const SPECIES = ['Dragonborn', 'Dwarf', 'Elf', 'Gnome', 'Goliath', 'Halfling', 'Human', 'Orc', 'Tiefling'];

// Content levels: PG-13 at most. They are shown on the campaign card and to the game master.
const CONTENT = {
  family: { name: 'Family', line: 'Gentle adventure: foes are driven off or give up, nothing frightening, no blood.' },
  adventure: { name: 'Adventure', line: 'Classic adventure: fights and danger told lightly, no gore, no cruelty.' },
  pg13: { name: 'PG-13', line: 'Fights and real danger; no gore, no sexual content.' },
};

/** Ability modifier of a score (SRD: 10–11 is +0, each 2 points is 1). */
const mod = (score) => Math.floor((Number(score) - 10) / 2);
/** Proficiency bonus by level (SRD: +2 at levels 1 to 4, +3 from level 5). */
const proficiency = (level) => (level >= 5 ? 3 : 2);
const signed = (n) => (n >= 0 ? `+${n}` : `−${Math.abs(n)}`);

// Spell slots by character level: [level 1, level 2, level 3 slots]
const FULL_SLOTS = { 1: [2, 0, 0], 2: [3, 0, 0], 3: [4, 2, 0], 4: [4, 3, 0], 5: [4, 3, 2] };
const HALF_SLOTS = { 1: [2, 0, 0], 2: [2, 0, 0], 3: [3, 0, 0], 4: [3, 0, 0], 5: [4, 2, 0] };

/**
 * The six classes. array: the SRD's suggested standard array for the class (str, dex, con, int, wis, cha). armor: {
 * base, dex: 'full' | 'max2' | 'none', shield, bonus } gives the Armor Class from the starting armour. weapons: [{ key,
 * name, dice, ability: 'str' | 'dex' | 'finesse', ranged }]. skills / expertise: fixed. spells: { <character level>:
 * [spell keys gained at that level] }. features: [{ key, level, name, text }]. asi: the ability that gets +2 at level 4
 * (the SRD's Ability Score Improvement, fixed on the class's main ability).
 */
const CLASSES = {
  fighter: {
    name: 'Fighter', color: '#b23a2e', blurb: 'Armour, a greatsword, and a second wind when it gets rough.',
    die: 10, hp1: 10, hpLevel: 6, primary: 'str', asi: 'str', saves: ['str', 'con'], array: [15, 14, 13, 8, 10, 12],
    skills: ['athletics', 'perception'], expertise: {},
    armor: { name: 'Chain Mail', base: 16, dex: 'none', shield: false, bonus: 1 }, // + Defense fighting style
    weapons: [
      { key: 'greatsword', name: 'Greatsword', dice: '2d6', ability: 'str', ranged: false },
      { key: 'javelin', name: 'Javelin', dice: '1d6', ability: 'str', ranged: true },
    ],
    gear: ['Chain Mail', 'Greatsword', 'Flail', '8 Javelins', 'Dungeoneer’s Pack'], gold: 4,
    caster: null, spells: {},
    features: [
      { key: 'defense', level: 1, name: 'Fighting Style: Defense', text: '+1 to Armor Class while wearing armour (already counted).' },
      { key: 'second_wind', level: 1, name: 'Second Wind', text: 'Bonus action: regain 1d10 + your level Hit Points. 2 uses (3 from level 4); one comes back on a short rest, all on a long rest.' },
      { key: 'action_surge', level: 2, name: 'Action Surge', text: 'Once per rest: make your Attack action twice this round.' },
      { key: 'improved_critical', level: 3, name: 'Champion: Improved Critical', text: 'Your weapon attacks are critical hits on a 19 or 20.' },
      { key: 'remarkable_athlete', level: 3, name: 'Champion: Remarkable Athlete', text: 'Advantage on Initiative and on Strength (Athletics) checks.' },
      { key: 'asi', level: 4, name: 'Ability Score Improvement', text: '+2 Strength.' },
      { key: 'extra_attack', level: 5, name: 'Extra Attack', text: 'Two attacks whenever you take the Attack action.' },
    ],
  },
  rogue: {
    name: 'Rogue', color: '#5b4a8a', blurb: 'Quiet, quick and deadly when an ally keeps the enemy busy.',
    die: 8, hp1: 8, hpLevel: 5, primary: 'dex', asi: 'dex', saves: ['dex', 'int'], array: [12, 15, 13, 14, 10, 8],
    skills: ['acrobatics', 'perception', 'sleight_of_hand', 'stealth'], expertise: { 1: ['sleight_of_hand', 'stealth'] },
    armor: { name: 'Leather Armor', base: 11, dex: 'full', shield: false, bonus: 0 },
    weapons: [
      { key: 'shortsword', name: 'Shortsword', dice: '1d6', ability: 'finesse', ranged: false },
      { key: 'shortbow', name: 'Shortbow', dice: '1d6', ability: 'dex', ranged: true },
    ],
    gear: ['Leather Armor', 'Shortsword', '2 Daggers', 'Shortbow and 20 Arrows', 'Thieves’ Tools', 'Burglar’s Pack'], gold: 8,
    caster: null, spells: {},
    features: [
      { key: 'expertise', level: 1, name: 'Expertise', text: 'Double proficiency in Stealth and Sleight of Hand.' },
      { key: 'sneak_attack', level: 1, name: 'Sneak Attack', text: 'Once per round, a hit deals extra damage (1d6; 2d6 from level 3; 3d6 at level 5) when you have Advantage or an ally is still standing in the fight.' },
      { key: 'cunning_action', level: 2, name: 'Cunning Action', text: 'You can dash, slip away or hide as a bonus action: say so in your action.' },
      { key: 'steady_aim', level: 3, name: 'Steady Aim', text: 'Bonus action: Advantage on your attack this round.' },
      { key: 'thief', level: 3, name: 'Thief: Fast Hands and Second-Story Work', text: 'Quick fingers and a sure climber: tell the game master what you try.' },
      { key: 'asi', level: 4, name: 'Ability Score Improvement', text: '+2 Dexterity.' },
      { key: 'uncanny_dodge', level: 5, name: 'Uncanny Dodge', text: 'The first hit against you each round deals half damage.' },
    ],
  },
  wizard: {
    name: 'Wizard', color: '#2f6f9f', blurb: 'Frail, clever, and holding the biggest spells in the party.',
    die: 6, hp1: 6, hpLevel: 4, primary: 'int', asi: 'int', saves: ['int', 'wis'], array: [8, 12, 13, 15, 14, 10],
    skills: ['arcana', 'investigation'], expertise: { 2: ['arcana'] },
    armor: { name: 'no armour', base: 10, dex: 'full', shield: false, bonus: 0 },
    weapons: [
      { key: 'quarterstaff', name: 'Quarterstaff', dice: '1d6', ability: 'str', ranged: false },
      { key: 'dagger', name: 'Dagger', dice: '1d4', ability: 'finesse', ranged: true },
    ],
    gear: ['Quarterstaff (arcane focus)', '2 Daggers', 'Robe', 'Spellbook', 'Scholar’s Pack'], gold: 5,
    caster: { ability: 'int', slots: FULL_SLOTS },
    spells: {
      1: ['fire_bolt', 'ray_of_frost', 'light', 'magic_missile', 'burning_hands', 'sleep', 'mage_armor'],
      2: ['detect_magic'],
      3: ['scorching_ray', 'shatter'],
      4: ['mage_hand', 'misty_step'],
      5: ['fireball', 'fly'],
    },
    features: [
      { key: 'ritual_adept', level: 1, name: 'Ritual Adept', text: 'You cast Detect Magic as a ritual: it needs no spell slot.' },
      { key: 'arcane_recovery', level: 1, name: 'Arcane Recovery', text: 'Once per long rest, a short rest gives back spell slots worth half your level (rounded up).' },
      { key: 'scholar', level: 2, name: 'Scholar', text: 'Double proficiency in Arcana.' },
      { key: 'potent_cantrip', level: 3, name: 'Evoker: Potent Cantrip', text: 'Your damage cantrips still deal half damage when they miss or the target saves.' },
      { key: 'asi', level: 4, name: 'Ability Score Improvement', text: '+2 Intelligence.' },
    ],
  },
  cleric: {
    name: 'Cleric', color: '#c9a227', blurb: 'The healer with a mace, a shield and a spark of the divine.',
    die: 8, hp1: 8, hpLevel: 5, primary: 'wis', asi: 'wis', saves: ['wis', 'cha'], array: [14, 8, 13, 10, 15, 12],
    skills: ['medicine', 'religion'], expertise: {},
    armor: { name: 'Chain Shirt and Shield', base: 13, dex: 'max2', shield: true, bonus: 0 },
    weapons: [{ key: 'mace', name: 'Mace', dice: '1d6', ability: 'str', ranged: false }],
    gear: ['Chain Shirt', 'Shield', 'Mace', 'Holy Symbol', 'Priest’s Pack'], gold: 7,
    caster: { ability: 'wis', slots: FULL_SLOTS },
    spells: {
      1: ['sacred_flame', 'guidance', 'light', 'thaumaturgy', 'cure_wounds', 'healing_word', 'bless', 'guiding_bolt'],
      2: ['shield_of_faith'],
      3: ['hold_person', 'lesser_restoration'],
      4: ['mending', 'aid'],
      5: ['mass_healing_word', 'spirit_guardians'],
    },
    features: [
      { key: 'thaumaturge', level: 1, name: 'Divine Order: Thaumaturge', text: 'One extra cantrip, and your Wisdom modifier is added to Arcana and Religion checks.' },
      { key: 'divine_spark', level: 2, name: 'Channel Divinity: Divine Spark', text: 'Heal one creature 1d8 + Wisdom, or harm one enemy for as much (Constitution save for half). Channel Divinity: 2 uses; one back on a short rest, all on a long rest.' },
      { key: 'turn_undead', level: 2, name: 'Channel Divinity: Turn Undead', text: 'Every undead enemy makes a Wisdom save or can’t attack until it is damaged. From level 5 (Sear Undead) those that fail also take 1d8 per Wisdom modifier.' },
      { key: 'disciple_of_life', level: 3, name: 'Life Domain: Disciple of Life', text: 'Your healing spells restore 2 + the spell’s level extra Hit Points.' },
      { key: 'preserve_life', level: 3, name: 'Life Domain: Preserve Life', text: 'Channel Divinity: restore 5 × your level Hit Points, shared among wounded allies (up to half their maximum each).' },
      { key: 'asi', level: 4, name: 'Ability Score Improvement', text: '+2 Wisdom.' },
    ],
  },
  ranger: {
    name: 'Ranger', color: '#3f7d3a', blurb: 'A longbow, a marked quarry, and the way through the wilds.',
    die: 10, hp1: 10, hpLevel: 6, primary: 'dex', asi: 'dex', saves: ['str', 'dex'], array: [12, 15, 13, 8, 14, 10],
    skills: ['perception', 'stealth', 'survival'], expertise: { 2: ['survival'] },
    armor: { name: 'Studded Leather Armor', base: 12, dex: 'full', shield: false, bonus: 0 },
    weapons: [
      { key: 'longbow', name: 'Longbow', dice: '1d8', ability: 'dex', ranged: true },
      { key: 'shortsword', name: 'Shortsword', dice: '1d6', ability: 'finesse', ranged: false },
    ],
    gear: ['Studded Leather Armor', 'Longbow and 20 Arrows', 'Shortsword', 'Scimitar', 'Explorer’s Pack'], gold: 7,
    caster: { ability: 'wis', slots: HALF_SLOTS },
    spells: {
      1: ['hunters_mark', 'cure_wounds', 'ensnaring_strike'],
      2: ['speak_with_animals'],
      3: ['goodberry'],
      4: ['fog_cloud'],
      5: ['pass_without_trace', 'lesser_restoration'],
    },
    features: [
      { key: 'favored_enemy', level: 1, name: 'Favored Enemy', text: 'You cast Hunter’s Mark twice (three times at level 5) per long rest without a spell slot.' },
      { key: 'deft_explorer', level: 2, name: 'Deft Explorer', text: 'Double proficiency in Survival.' },
      { key: 'archery', level: 2, name: 'Fighting Style: Archery', text: '+2 to attack rolls with ranged weapons.' },
      { key: 'colossus_slayer', level: 3, name: 'Hunter: Colossus Slayer', text: 'Once per round, a weapon hit on an already wounded target deals 1d8 extra damage.' },
      { key: 'asi', level: 4, name: 'Ability Score Improvement', text: '+2 Dexterity.' },
      { key: 'extra_attack', level: 5, name: 'Extra Attack', text: 'Two attacks whenever you take the Attack action.' },
    ],
  },
  bard: {
    name: 'Bard', color: '#b0478a', blurb: 'Words that wound, songs that heal, and a little of everything.',
    die: 8, hp1: 8, hpLevel: 5, primary: 'cha', asi: 'cha', saves: ['dex', 'cha'], array: [8, 14, 12, 13, 10, 15],
    skills: ['deception', 'performance', 'persuasion'], expertise: { 2: ['performance', 'persuasion'] }, lore: ['arcana', 'history', 'insight'],
    armor: { name: 'Leather Armor', base: 11, dex: 'full', shield: false, bonus: 0 },
    weapons: [{ key: 'dagger', name: 'Dagger', dice: '1d4', ability: 'finesse', ranged: true }],
    gear: ['Leather Armor', '2 Daggers', 'Lute', 'Entertainer’s Pack'], gold: 19,
    caster: { ability: 'cha', slots: FULL_SLOTS },
    spells: {
      1: ['vicious_mockery', 'minor_illusion', 'healing_word', 'dissonant_whispers', 'faerie_fire', 'thunderwave'],
      2: ['cure_wounds'],
      3: ['shatter'],
      4: ['starry_wisp', 'invisibility'],
      5: ['hypnotic_pattern', 'mass_healing_word'],
    },
    features: [
      { key: 'bardic_inspiration', level: 1, name: 'Bardic Inspiration', text: 'Bonus action: an ally gets a die (d6; d8 at level 5) that is added to their next failed attack, check or save. Uses: your Charisma modifier (at least 1) per long rest; from level 5 also back on a short rest.' },
      { key: 'expertise', level: 2, name: 'Expertise', text: 'Double proficiency in Performance and Persuasion.' },
      { key: 'jack_of_all_trades', level: 2, name: 'Jack of All Trades', text: 'Half your proficiency bonus on skill checks you are not proficient in.' },
      { key: 'lore', level: 3, name: 'College of Lore', text: 'Proficiency in Arcana, History and Insight.' },
      { key: 'asi', level: 4, name: 'Ability Score Improvement', text: '+2 Charisma.' },
      { key: 'font_of_inspiration', level: 5, name: 'Font of Inspiration', text: 'Your Bardic Inspiration die is a d8, and the uses come back on a short rest too.' },
    ],
  },
};
const CLASS_KEYS = Object.keys(CLASSES);

/**
 * The spells, light. level 0 = cantrip. time: 'action' | 'bonus'. kind:
 *   attack  — a spell attack roll against Armor Class; dice on a hit (rays: that many attack rolls)
 *   save    — the targets roll a save (ability) against the caster's spell save DC; dice on a failure, half: true = half on a save
 *   auto    — damage without a roll (darts × dice)
 *   heal    — dice + the casting modifier (flat: no modifier), targets allies (max = how many)
 *   buff    — puts an effect on allies; effect = the key in EFFECTS
 *   debuff  — a save or the enemy gets an effect (no damage)
 *   utility — a story spell: the bot says it was cast and the game master tells what happens
 * dice5: the cantrip's dice from character level 5 (the SRD's Cantrip Upgrade). max: how many targets at most.
 */
const SPELLS = {
  // Wizard
  fire_bolt: { name: 'Fire Bolt', level: 0, time: 'action', kind: 'attack', dice: '1d10', dice5: '2d10', type: 'fire', text: 'Ranged spell attack: 1d10 fire damage (2d10 at level 5).' },
  ray_of_frost: { name: 'Ray of Frost', level: 0, time: 'action', kind: 'attack', dice: '1d8', dice5: '2d8', type: 'cold', text: 'Ranged spell attack: 1d8 cold damage (2d8 at level 5).' },
  light: { name: 'Light', level: 0, time: 'action', kind: 'utility', text: 'An object you touch shines like a torch for an hour.' },
  mage_hand: { name: 'Mage Hand', level: 0, time: 'action', kind: 'utility', text: 'A ghostly hand that carries small things up to 30 feet away.' },
  magic_missile: { name: 'Magic Missile', level: 1, time: 'action', kind: 'auto', darts: 3, dice: '1d4+1', type: 'force', text: 'Three darts that always hit: 1d4 + 1 force damage each.' },
  burning_hands: { name: 'Burning Hands', level: 1, time: 'action', kind: 'save', save: 'dex', dice: '3d6', half: true, max: 3, type: 'fire', text: 'A cone of flame on up to 3 enemies: Dexterity save, 3d6 fire damage, half on a save.' },
  sleep: { name: 'Sleep', level: 1, time: 'action', kind: 'debuff', save: 'wis', effect: 'asleep', max: 2, text: 'Up to 2 enemies: Wisdom save or they drift off and can’t act until damaged or the next round ends.' },
  mage_armor: { name: 'Mage Armor', level: 1, time: 'action', kind: 'buff', effect: 'mage_armor', max: 1, until: 'long', self: true, text: 'Your Armor Class becomes 13 + Dexterity until your next long rest.' },
  detect_magic: { name: 'Detect Magic', level: 1, time: 'action', kind: 'utility', ritual: true, text: 'You sense magic within 30 feet for a few minutes.' },
  scorching_ray: { name: 'Scorching Ray', level: 2, time: 'action', kind: 'attack', rays: 3, dice: '2d6', type: 'fire', text: 'Three rays, each a ranged spell attack for 2d6 fire damage.' },
  shatter: { name: 'Shatter', level: 2, time: 'action', kind: 'save', save: 'con', dice: '3d8', half: true, max: 3, type: 'thunder', text: 'A burst of sound on up to 3 enemies: Constitution save, 3d8 thunder damage, half on a save.' },
  misty_step: { name: 'Misty Step', level: 2, time: 'bonus', kind: 'utility', text: 'You teleport up to 30 feet to a place you can see.' },
  fireball: { name: 'Fireball', level: 3, time: 'action', kind: 'save', save: 'dex', dice: '8d6', half: true, max: 6, type: 'fire', text: 'An explosion on up to 6 enemies: Dexterity save, 8d6 fire damage, half on a save.' },
  fly: { name: 'Fly', level: 3, time: 'action', kind: 'utility', text: 'One creature you touch can fly for up to ten minutes.' },
  // Cleric
  sacred_flame: { name: 'Sacred Flame', level: 0, time: 'action', kind: 'save', save: 'dex', dice: '1d8', dice5: '2d8', half: false, max: 1, type: 'radiant', text: 'Dexterity save or 1d8 radiant damage (2d8 at level 5).' },
  guidance: { name: 'Guidance', level: 0, time: 'action', kind: 'buff', effect: 'guidance', max: 1, until: 'use', text: 'One ally adds 1d4 to their next skill check.' },
  thaumaturgy: { name: 'Thaumaturgy', level: 0, time: 'action', kind: 'utility', text: 'A small wonder: a booming voice, flickering flames, a door that flies open.' },
  mending: { name: 'Mending', level: 0, time: 'action', kind: 'utility', text: 'You repair a single break or tear in an object.' },
  cure_wounds: { name: 'Cure Wounds', level: 1, time: 'action', kind: 'heal', dice: '2d8', max: 1, text: 'One creature you touch regains 2d8 + your casting modifier Hit Points.' },
  healing_word: { name: 'Healing Word', level: 1, time: 'bonus', kind: 'heal', dice: '2d4', max: 1, text: 'Bonus action: one ally regains 2d4 + your casting modifier Hit Points.' },
  bless: { name: 'Bless', level: 1, time: 'action', kind: 'buff', effect: 'blessed', max: 3, until: 'fight', text: 'Up to 3 allies add 1d4 to attack rolls and saves until the fight ends.' },
  guiding_bolt: { name: 'Guiding Bolt', level: 1, time: 'action', kind: 'attack', dice: '4d6', type: 'radiant', mark: 'lit', text: 'Ranged spell attack: 4d6 radiant damage, and the next attack against the target has Advantage.' },
  shield_of_faith: { name: 'Shield of Faith', level: 1, time: 'bonus', kind: 'buff', effect: 'shield_of_faith', max: 1, until: 'fight', text: 'Bonus action: one ally gets +2 Armor Class until the fight ends.' },
  hold_person: { name: 'Hold Person', level: 2, time: 'action', kind: 'debuff', save: 'wis', effect: 'paralyzed', max: 1, only: 'Humanoid', text: 'One humanoid: Wisdom save or it is paralyzed (it can’t act and attacks against it have Advantage); it saves again at the end of each of its turns.' },
  lesser_restoration: { name: 'Lesser Restoration', level: 2, time: 'bonus', kind: 'cleanse', max: 1, text: 'Bonus action: ends Poisoned, Paralyzed or Restrained on one ally.' },
  aid: { name: 'Aid', level: 2, time: 'action', kind: 'buff', effect: 'aid', max: 3, until: 'long', text: 'Up to 3 allies get +5 Hit Points and +5 maximum Hit Points until the next long rest.' },
  mass_healing_word: { name: 'Mass Healing Word', level: 3, time: 'bonus', kind: 'heal', dice: '2d4', max: 6, text: 'Bonus action: up to 6 allies regain 2d4 + your casting modifier Hit Points.' },
  spirit_guardians: { name: 'Spirit Guardians', level: 3, time: 'action', kind: 'save', save: 'wis', dice: '3d8', half: true, max: 6, type: 'radiant', text: 'Spirits strike up to 6 enemies near you: Wisdom save, 3d8 radiant damage, half on a save (light rule: once, when you cast it).' },
  // Ranger
  hunters_mark: { name: 'Hunter’s Mark', level: 1, time: 'bonus', kind: 'mark', effect: 'marked', free: 'favored_enemy', text: 'Bonus action: mark one enemy. Your weapon hits deal 1d6 extra force damage to it until it falls or the fight ends.' },
  ensnaring_strike: { name: 'Ensnaring Strike', level: 1, time: 'bonus', kind: 'rider', save: 'str', effect: 'restrained', text: 'Bonus action with an attack: if the attack hits, the target makes a Strength save or is restrained through the next round and takes 1d6 damage at the start of its turn.' },
  speak_with_animals: { name: 'Speak with Animals', level: 1, time: 'action', kind: 'utility', text: 'For ten minutes you can talk with beasts.' },
  goodberry: { name: 'Goodberry', level: 1, time: 'action', kind: 'pool', amount: 10, text: 'Ten berries of 1 Hit Point each, shared among the most wounded allies.' },
  fog_cloud: { name: 'Fog Cloud', level: 1, time: 'action', kind: 'utility', text: 'A thick fog fills a 20-foot sphere.' },
  pass_without_trace: { name: 'Pass without Trace', level: 2, time: 'action', kind: 'buff', effect: 'pass_without_trace', max: 6, until: 'rest', text: 'The whole party gets +10 on Stealth checks until the next rest.' },
  // Bard
  vicious_mockery: { name: 'Vicious Mockery', level: 0, time: 'action', kind: 'save', save: 'wis', dice: '1d6', dice5: '2d6', half: false, max: 1, type: 'psychic', mark: 'mocked', text: 'Wisdom save or 1d6 psychic damage (2d6 at level 5) and Disadvantage on its next attack.' },
  minor_illusion: { name: 'Minor Illusion', level: 0, time: 'action', kind: 'utility', text: 'A sound or a small image that lasts a minute.' },
  starry_wisp: { name: 'Starry Wisp', level: 0, time: 'action', kind: 'attack', dice: '1d8', dice5: '2d8', type: 'radiant', text: 'Ranged spell attack: 1d8 radiant damage (2d8 at level 5).' },
  dissonant_whispers: { name: 'Dissonant Whispers', level: 1, time: 'action', kind: 'save', save: 'wis', dice: '3d6', half: true, max: 1, type: 'psychic', text: 'One enemy: Wisdom save, 3d6 psychic damage, half on a save.' },
  faerie_fire: { name: 'Faerie Fire', level: 1, time: 'action', kind: 'debuff', save: 'dex', effect: 'outlined', max: 3, text: 'Up to 3 enemies: Dexterity save or they glow, and attacks against them have Advantage until the fight ends.' },
  thunderwave: { name: 'Thunderwave', level: 1, time: 'action', kind: 'save', save: 'con', dice: '2d8', half: true, max: 3, type: 'thunder', text: 'A wave of thunder on up to 3 enemies: Constitution save, 2d8 thunder damage, half on a save.' },
  invisibility: { name: 'Invisibility', level: 2, time: 'action', kind: 'utility', text: 'One creature you touch is invisible for up to an hour, or until it attacks or casts a spell.' },
  hypnotic_pattern: { name: 'Hypnotic Pattern', level: 3, time: 'action', kind: 'debuff', save: 'wis', effect: 'charmed', max: 4, text: 'Up to 4 enemies: Wisdom save or they stare at the pattern and can’t act until they are damaged or the fight ends.' },
};

/**
 * Effects (conditions) the bot knows. on: 'pc' | 'enemy' | 'both'. gm: the game master may set or clear it by hand.
 * What each one does is applied in src/questboard.js (attackMods(), saveBonus(), canAct()).
 */
const EFFECTS = {
  defending: { name: 'Defending', on: 'pc', text: 'Attacks against you have Disadvantage this round.' },
  blessed: { name: 'Blessed', on: 'pc', gm: true, text: '+1d4 on attack rolls and saves.' },
  inspired: { name: 'Inspired', on: 'pc', text: 'A Bardic Inspiration die is added to the next failed attack, check or save.' },
  guidance: { name: 'Guidance', on: 'pc', text: '+1d4 on the next skill check.' },
  mage_armor: { name: 'Mage Armor', on: 'pc', text: 'Armor Class 13 + Dexterity.' },
  shield_of_faith: { name: 'Shield of Faith', on: 'pc', text: '+2 Armor Class.' },
  aid: { name: 'Aid', on: 'pc', text: '+5 maximum Hit Points.' },
  pass_without_trace: { name: 'Pass without Trace', on: 'pc', text: '+10 on Stealth checks.' },
  poisoned: { name: 'Poisoned', on: 'both', gm: true, text: 'Disadvantage on attack rolls and ability checks.' },
  restrained: { name: 'Restrained', on: 'both', gm: true, text: 'Disadvantage on its attacks; attacks against it have Advantage.' },
  paralyzed: { name: 'Paralyzed', on: 'both', gm: true, text: 'Can’t act; attacks against it have Advantage.' },
  frightened: { name: 'Frightened', on: 'both', gm: true, text: 'Disadvantage on attack rolls and ability checks.' },
  prone: { name: 'Prone', on: 'both', gm: true, text: 'Disadvantage on its attacks.' },
  asleep: { name: 'Asleep', on: 'enemy', text: 'Can’t act until damaged.' },
  charmed: { name: 'Charmed', on: 'enemy', text: 'Can’t act until damaged.' },
  turned: { name: 'Turned', on: 'enemy', text: 'Can’t attack until damaged.' },
  outlined: { name: 'Outlined', on: 'enemy', text: 'Attacks against it have Advantage.' },
  marked: { name: 'Marked', on: 'enemy', text: 'The ranger’s weapon hits deal 1d6 extra damage.' },
  lit: { name: 'Lit up', on: 'enemy', text: 'The next attack against it has Advantage.' },
  mocked: { name: 'Mocked', on: 'enemy', text: 'Disadvantage on its next attack.' },
};

/**
 * Enemies from the SRD 5.2.1's stat blocks: Armor Class, Hit Points, the Initiative modifier and the main melee attack
 * (bonus, damage with its extra dice, how many per turn). saves: dex = the Initiative modifier, con = from the Hit Dice
 * formula, str = from the attack; wis from general knowledge of the stat block (not read back). Light: riders (knocked
 * prone, grappled, paralysis, recharge attacks) are left out.
 */
const MONSTERS = {
  giant_rat: { name: 'Giant Rat', cr: '1/8', type: 'Beast', ac: 13, hp: 7, init: 3, attack: { name: 'Bite', bonus: 5, dice: '1d4+3' }, attacks: 1, saves: { str: -2, dex: 3, con: 0, wis: 0 } },
  kobold: { name: 'Kobold Warrior', cr: '1/8', type: 'Dragon', ac: 14, hp: 7, init: 2, attack: { name: 'Dagger', bonus: 4, dice: '1d4+2' }, attacks: 1, saves: { str: -2, dex: 2, con: -1, wis: -2 } },
  bandit: { name: 'Bandit', cr: '1/8', type: 'Humanoid', ac: 12, hp: 11, init: 1, attack: { name: 'Scimitar', bonus: 3, dice: '1d6+1' }, attacks: 1, saves: { str: 0, dex: 1, con: 1, wis: 0 } },
  cultist: { name: 'Cultist', cr: '1/8', type: 'Humanoid', ac: 12, hp: 9, init: 1, attack: { name: 'Ritual Sickle', bonus: 3, dice: '1d4+2' }, attacks: 1, saves: { str: 0, dex: 1, con: 0, wis: 0 } },
  guard: { name: 'Guard', cr: '1/8', type: 'Humanoid', ac: 16, hp: 11, init: 1, attack: { name: 'Spear', bonus: 3, dice: '1d6+1' }, attacks: 1, saves: { str: 1, dex: 1, con: 1, wis: 0 } },
  wolf: { name: 'Wolf', cr: '1/4', type: 'Beast', ac: 12, hp: 11, init: 2, attack: { name: 'Bite', bonus: 4, dice: '1d6+2' }, attacks: 1, saves: { str: 2, dex: 2, con: 1, wis: 1 } },
  goblin: { name: 'Goblin Warrior', cr: '1/4', type: 'Fey', ac: 15, hp: 10, init: 2, attack: { name: 'Scimitar', bonus: 4, dice: '1d6+2' }, attacks: 1, saves: { str: -1, dex: 2, con: 0, wis: -1 } },
  skeleton: { name: 'Skeleton', cr: '1/4', type: 'Undead', ac: 14, hp: 13, init: 3, attack: { name: 'Shortsword', bonus: 5, dice: '1d6+3' }, attacks: 1, saves: { str: 0, dex: 3, con: 2, wis: -1 } },
  zombie: { name: 'Zombie', cr: '1/4', type: 'Undead', ac: 8, hp: 15, init: -2, attack: { name: 'Slam', bonus: 3, dice: '1d8+1' }, attacks: 1, saves: { str: 1, dex: -2, con: 3, wis: 0 } },
  giant_wolf_spider: { name: 'Giant Wolf Spider', cr: '1/4', type: 'Beast', ac: 13, hp: 11, init: 3, attack: { name: 'Bite', bonus: 5, dice: '1d4+3+2d6' }, attacks: 1, saves: { str: 1, dex: 3, con: 1, wis: 1 } },
  gnoll: { name: 'Gnoll Warrior', cr: '1/2', type: 'Fiend', ac: 15, hp: 27, init: 1, attack: { name: 'Rend', bonus: 4, dice: '1d6+2' }, attacks: 1, saves: { str: 2, dex: 1, con: 0, wis: 0 } },
  hobgoblin: { name: 'Hobgoblin Warrior', cr: '1/2', type: 'Fey', ac: 18, hp: 11, init: 3, attack: { name: 'Longsword', bonus: 3, dice: '2d10+1' }, attacks: 1, saves: { str: 1, dex: 1, con: 1, wis: 0 } },
  shadow: { name: 'Shadow', cr: '1/2', type: 'Undead', ac: 12, hp: 27, init: 2, attack: { name: 'Draining Swipe', bonus: 4, dice: '1d6+2' }, attacks: 1, saves: { str: -2, dex: 2, con: 1, wis: 0 } },
  worg: { name: 'Worg', cr: '1/2', type: 'Fey', ac: 13, hp: 26, init: 1, attack: { name: 'Bite', bonus: 5, dice: '1d8+3' }, attacks: 1, saves: { str: 3, dex: 1, con: 1, wis: 0 } },
  tough: { name: 'Tough', cr: '1/2', type: 'Humanoid', ac: 12, hp: 32, init: 1, attack: { name: 'Mace', bonus: 4, dice: '1d6+2' }, attacks: 1, saves: { str: 2, dex: 1, con: 2, wis: 0 } },
  dire_wolf: { name: 'Dire Wolf', cr: '1', type: 'Beast', ac: 14, hp: 22, init: 2, attack: { name: 'Bite', bonus: 5, dice: '1d8+3' }, attacks: 1, saves: { str: 3, dex: 2, con: 2, wis: 1 } },
  giant_spider: { name: 'Giant Spider', cr: '1', type: 'Beast', ac: 14, hp: 26, init: 3, attack: { name: 'Bite', bonus: 5, dice: '1d8+3+2d6' }, attacks: 1, saves: { str: 2, dex: 3, con: 1, wis: 0 } },
  ghoul: { name: 'Ghoul', cr: '1', type: 'Undead', ac: 12, hp: 22, init: 2, attack: { name: 'Bite', bonus: 4, dice: '1d6+2+1d6' }, attacks: 2, saves: { str: 1, dex: 2, con: 0, wis: 0 } },
  bugbear: { name: 'Bugbear Warrior', cr: '1', type: 'Fey', ac: 14, hp: 33, init: 2, attack: { name: 'Light Hammer', bonus: 4, dice: '3d4+2' }, attacks: 1, saves: { str: 2, dex: 2, con: 1, wis: 1 } },
  goblin_boss: { name: 'Goblin Boss', cr: '1', type: 'Fey', ac: 17, hp: 21, init: 2, attack: { name: 'Scimitar', bonus: 4, dice: '1d6+2' }, attacks: 2, saves: { str: 0, dex: 2, con: 0, wis: -1 } },
  bandit_captain: { name: 'Bandit Captain', cr: '2', type: 'Humanoid', ac: 15, hp: 52, init: 3, attack: { name: 'Scimitar', bonus: 5, dice: '1d6+3' }, attacks: 2, saves: { str: 2, dex: 5, con: 2, wis: 2 } },
  ogre: { name: 'Ogre', cr: '2', type: 'Giant', ac: 11, hp: 68, init: -1, attack: { name: 'Greatclub', bonus: 6, dice: '2d8+4' }, attacks: 1, saves: { str: 4, dex: -1, con: 3, wis: -2 } },
  owlbear: { name: 'Owlbear', cr: '3', type: 'Monstrosity', ac: 13, hp: 59, init: 1, attack: { name: 'Rend', bonus: 7, dice: '2d8+5' }, attacks: 2, saves: { str: 5, dex: 1, con: 3, wis: 1 } },
  wight: { name: 'Wight', cr: '3', type: 'Undead', ac: 14, hp: 82, init: 4, attack: { name: 'Necrotic Sword', bonus: 4, dice: '1d8+2+1d8' }, attacks: 2, saves: { str: 2, dex: 2, con: 3, wis: 1 } },
  troll: { name: 'Troll', cr: '5', type: 'Giant', ac: 15, hp: 94, init: 1, attack: { name: 'Rend', bonus: 7, dice: '2d6+4' }, attacks: 3, saves: { str: 4, dex: 1, con: 5, wis: -1 } },
};

// The nine maps: the file in assets/questboard and what it shows.
const MAPS = {
  world: { name: 'World map', file: 'map-world.webp' },
  town: { name: 'Town', file: 'map-town.webp' },
  tavern: { name: 'Tavern', file: 'map-tavern.webp' },
  'forest-road': { name: 'Forest road', file: 'map-forest-road.webp' },
  'mountain-pass': { name: 'Mountain pass', file: 'map-mountain-pass.webp' },
  swamp: { name: 'Swamp', file: 'map-swamp.webp' },
  cave: { name: 'Cave', file: 'map-cave.webp' },
  crypt: { name: 'Crypt', file: 'map-crypt.webp' },
  castle: { name: 'Castle ruin', file: 'map-castle.webp' },
};

// The only item with rules; everything else in a pack is story.
const ITEMS = { potion: { name: 'Potion of Healing', dice: '2d4+2', time: 'bonus', text: 'Bonus action: you or an ally next to you regains 2d4 + 2 Hit Points.' } };
const STARTING_POTIONS = 1; // light: every new character carries one (not in the SRD's starting equipment)

// ---------------------------------------------------------------- characters

/** True when `scores` (six numbers in the order of ABILITIES) is the standard array in some order. */
function isStandardArray(scores) {
  if (!Array.isArray(scores) || scores.length !== 6) return false;
  return [...scores].map(Number).sort((a, b) => b - a).join(',') === STANDARD_ARRAY.join(',');
}

/** Six numbers from what a player typed ("15 14 13 8 10 12", "STR 15, DEX 14 …"): null when it isn't six whole numbers. */
function parseScores(text) {
  const nums = String(text || '').match(/\d+/g);
  if (!nums || nums.length !== 6) return null;
  return nums.map(Number);
}

/** The ability scores of a character at a level: the array as assigned, plus the level 4 improvement (+2, at most 20). */
function scoresAt(cls, base, level) {
  const out = {};
  ABILITIES.forEach((a, k) => { out[a] = Number(Array.isArray(base) ? base[k] : base[a]); });
  if (level >= 4) out[CLASSES[cls].asi] = Math.min(20, out[CLASSES[cls].asi] + 2);
  return out;
}

const features = (cls, level) => CLASSES[cls].features.filter((f) => f.level <= level);
const hasFeature = (cls, level, key) => CLASSES[cls].features.some((f) => f.key === key && f.level <= level);

/** Every spell key a character of this class knows at this level, cantrips first, then by spell level. */
function spellsKnown(cls, level) {
  const out = [];
  for (let l = 1; l <= level; l += 1) out.push(...(CLASSES[cls].spells[l] || []));
  return out.sort((a, b) => SPELLS[a].level - SPELLS[b].level);
}
const slotsAt = (cls, level) => (CLASSES[cls].caster ? [...CLASSES[cls].caster.slots[level]] : [0, 0, 0]);

/** Maximum Hit Points: the SRD's fixed numbers (level 1: the die's maximum; later levels: the fixed gain) + Constitution each level. */
function maxHp(cls, scores, level) {
  const c = CLASSES[cls];
  const con = mod(scores.con);
  return Math.max(1, c.hp1 + con) + Math.max(1, c.hpLevel + con) * (level - 1);
}

/** Armor Class from the starting armour. effects: the character's effect keys. */
function armorClass(cls, scores, effects = []) {
  const a = CLASSES[cls].armor;
  const dex = mod(scores.dex);
  let ac = a.base + (a.dex === 'full' ? dex : a.dex === 'max2' ? Math.min(2, dex) : 0) + (a.shield ? 2 : 0) + a.bonus;
  if (effects.includes('mage_armor') && a.base === 10) ac = Math.max(ac, 13 + dex);
  if (effects.includes('shield_of_faith')) ac += 2;
  return ac;
}

/** The skill keys a character is proficient in, and the ones with double proficiency. */
function skillSets(cls, level) {
  const c = CLASSES[cls];
  const prof = new Set(c.skills);
  if (c.lore && level >= 3) for (const s of c.lore) prof.add(s);
  const expert = new Set();
  for (const [lvl, list] of Object.entries(c.expertise || {})) if (level >= Number(lvl)) for (const s of list) expert.add(s);
  return { prof, expert };
}

/** The bonus on a skill check. effects: the character's effect keys (Pass without Trace). */
function skillBonus(cls, scores, level, skill, effects = []) {
  const s = SKILLS[skill];
  const { prof, expert } = skillSets(cls, level);
  const pb = proficiency(level);
  let bonus = mod(scores[s.ability]);
  if (expert.has(skill)) bonus += pb * 2;
  else if (prof.has(skill)) bonus += pb;
  else if (hasFeature(cls, level, 'jack_of_all_trades')) bonus += Math.floor(pb / 2);
  if (hasFeature(cls, level, 'thaumaturge') && (skill === 'arcana' || skill === 'religion')) bonus += Math.max(1, mod(scores.wis));
  if (skill === 'stealth' && effects.includes('pass_without_trace')) bonus += 10;
  return bonus;
}
const saveBonus = (cls, scores, level, ability) => mod(scores[ability]) + (CLASSES[cls].saves.includes(ability) ? proficiency(level) : 0);

/** A weapon attack of a character: { bonus, dice, mod, name, ranged }. */
function weaponAttack(cls, scores, level, weaponKey) {
  const c = CLASSES[cls];
  const w = c.weapons.find((x) => x.key === weaponKey) || c.weapons[0];
  const ability = w.ability === 'finesse' ? (mod(scores.dex) >= mod(scores.str) ? 'dex' : 'str') : w.ability;
  const m = mod(scores[ability]);
  let bonus = m + proficiency(level);
  if (w.ranged && w.ability === 'dex' && hasFeature(cls, level, 'archery')) bonus += 2;
  return { key: w.key, name: w.name, bonus, dice: w.dice, mod: m, ranged: w.ranged, finesse: w.ability !== 'str' };
}
const attacksPerAction = (cls, level) => (hasFeature(cls, level, 'extra_attack') ? 2 : 1);
const sneakDice = (level) => (level >= 5 ? 3 : level >= 3 ? 2 : 1);
const inspirationDie = (level) => (level >= 5 ? 8 : 6);

/** Spellcasting numbers: { ability, mod, dc, attack } or null for a class without spells. */
function casting(cls, scores, level) {
  const c = CLASSES[cls].caster;
  if (!c) return null;
  const m = mod(scores[c.ability]);
  return { ability: c.ability, mod: m, dc: 8 + m + proficiency(level), attack: m + proficiency(level) };
}

/** How often a limited feature can be used at this level (0 = the class doesn't have it yet). */
function featureUses(cls, scores, level, key) {
  if (key === 'second_wind') return hasFeature(cls, level, key) ? (level >= 4 ? 3 : 2) : 0;
  if (key === 'action_surge') return hasFeature(cls, level, key) ? 1 : 0;
  if (key === 'channel_divinity') return hasFeature(cls, level, 'divine_spark') ? 2 : 0;
  if (key === 'bardic_inspiration') return hasFeature(cls, level, key) ? Math.max(1, mod(scores.cha)) : 0;
  if (key === 'favored_enemy') return hasFeature(cls, level, key) ? (level >= 5 ? 3 : 2) : 0;
  if (key === 'arcane_recovery') return hasFeature(cls, level, key) ? 1 : 0;
  return 0;
}
const LIMITED = ['second_wind', 'action_surge', 'channel_divinity', 'bardic_inspiration', 'favored_enemy', 'arcane_recovery'];

/** What a character gains when the party reaches `level` (for the level-up post): lines of text. */
function gainsAt(cls, level) {
  const c = CLASSES[cls];
  const out = c.features.filter((f) => f.level === level).map((f) => `**${f.name}**: ${f.text}`);
  const spells = (c.spells[level] || []).map((k) => SPELLS[k].name);
  if (spells.length) out.push(`New spells: ${spells.join(', ')}.`);
  if (c.caster) {
    const now = c.caster.slots[level];
    const before = c.caster.slots[level - 1] || [0, 0, 0];
    if (now.join() !== before.join()) out.push(`Spell slots: ${now.map((n, k) => (n ? `${n} of level ${k + 1}` : null)).filter(Boolean).join(', ')}.`);
  }
  if (proficiency(level) !== proficiency(level - 1)) out.push(`Proficiency bonus ${signed(proficiency(level))}.`);
  return out;
}

module.exports = {
  CREDIT, CREDIT_SHORT, MAX_LEVEL, MAX_PLAYERS, ABILITIES, ABILITY_NAMES, ABILITY_SHORT, STANDARD_ARRAY, SKILLS, SPECIES, CONTENT,
  CLASSES, CLASS_KEYS, SPELLS, EFFECTS, MONSTERS, MAPS, ITEMS, STARTING_POTIONS, LIMITED,
  mod, proficiency, signed, isStandardArray, parseScores, scoresAt, features, hasFeature, spellsKnown, slotsAt, maxHp, armorClass,
  skillSets, skillBonus, saveBonus, weaponAttack, attacksPerAction, sneakDice, inspirationDie, casting, featureUses, gainsAt,
};
