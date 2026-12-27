/**
 * Animal pictures and facts.
 *
 * The bot only passes picture links on (Discord loads the picture), so this costs a small machine almost nothing. Every
 * animal has one or more free sources, tried in order with a short time limit. A server can add its own picture links
 * per animal (Fun settings), which are used when no source answers, and are the only source for animals that no free
 * service has (owl, capybara, axolotl, …).
 *
 * The sources could not be tested from the machine this was written on: if one stops working, the next one or
 * the server's own links are used, and the member gets a clear message when nothing works.
 */
const TIMEOUT = 5000;

async function getJson(url, headers = {}) {
  const res = await require('./netget').open(url, { signal: AbortSignal.timeout(TIMEOUT), headers: { 'User-Agent': require('./identity').userAgent(), ...headers } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return require('./netget').json(res);
}
const https = (u) => (typeof u === 'string' && /^https:\/\/\S+$/i.test(u) ? u : null);
const sra = (name) => async () => https((await getJson(`https://some-random-api.com/animal/${name}`)).image);

const catApiHeaders = () => (process.env.CAT_API_KEY ? { 'x-api-key': process.env.CAT_API_KEY } : {});
const SOURCES = {
  cat: [
    async () => https((await getJson('https://api.thecatapi.com/v1/images/search', catApiHeaders()))[0]?.url),
    async () => `https://cataas.com/cat?position=center&r=${Date.now()}${Math.floor(Math.random() * 1e6)}`, // a new picture for every link
  ],
  dog: [async () => https((await getJson('https://dog.ceo/api/breeds/image/random')).message), async () => https((await getJson('https://api.thedogapi.com/v1/images/search'))[0]?.url)],
  fox: [async () => https((await getJson('https://randomfox.ca/floof/')).image), sra('fox')],
  duck: [async () => https((await getJson('https://random-d.uk/api/v2/random')).url)],
  bird: [sra('bird')],
  panda: [sra('panda')],
  redpanda: [sra('red_panda')],
  koala: [sra('koala')],
  kangaroo: [sra('kangaroo')],
  raccoon: [sra('raccoon')],
  bunny: [async () => https((await getJson('https://api.bunnies.io/v2/loop/random/?media=gif,png')).media?.gif)],
};

/** Every animal the bot knows. Those without a free source only work with the server's own links. */
const ANIMALS = {
  cat: '🐱 Cat', dog: '🐶 Dog', fox: '🦊 Fox', bird: '🐦 Bird', duck: '🦆 Duck', bunny: '🐰 Bunny', panda: '🐼 Panda', redpanda: '🐾 Red panda',
  koala: '🐨 Koala', kangaroo: '🦘 Kangaroo', raccoon: '🦝 Raccoon', owl: '🦉 Owl', frog: '🐸 Frog', axolotl: '🦎 Axolotl', penguin: '🐧 Penguin',
  capybara: '🦫 Capybara', wolf: '🐺 Wolf', otter: '🦦 Otter',
};
/** The ones /animal offers (cat, dog and fox have their own commands). */
const OTHER = Object.keys(ANIMALS).filter((a) => !['cat', 'dog', 'fox'].includes(a));

// ---------- dog breeds (for /dog breed) ----------
let breedCache = null;
let breedAt = 0;
const FALLBACK_BREEDS = ['akita', 'beagle', 'borzoi', 'boxer', 'chihuahua', 'corgi', 'dachshund', 'dalmatian', 'husky', 'labrador', 'malamute', 'pug', 'samoyed', 'shiba', 'retriever golden', 'shepherd german', 'poodle standard', 'pomeranian', 'rottweiler', 'terrier yorkshire'];
async function dogBreeds() {
  if (breedCache && Date.now() - breedAt < 24 * 3600e3) return breedCache;
  try {
    const all = (await getJson('https://dog.ceo/api/breeds/list/all')).message;
    breedCache = Object.entries(all).flatMap(([b, subs]) => (subs.length ? subs.map((s) => `${b} ${s}`) : [b])).sort();
    breedAt = Date.now();
  } catch {
    return breedCache || FALLBACK_BREEDS;
  }
  return breedCache;
}
const BREED = /^[a-z]{2,30}( [a-z]{2,30})?$/;
async function dogOfBreed(breed) {
  const b = String(breed || '').toLowerCase().trim();
  if (!BREED.test(b)) return null;
  const [main, sub] = b.split(' ');
  return https((await getJson(`https://dog.ceo/api/breed/${main}${sub ? `/${sub}` : ''}/images/random`)).message);
}

/** A picture link for an animal, or null. `own` = the server's own links: [{ animal, url }]. */
async function picture(animal, own = [], { breed } = {}) {
  if (!ANIMALS[animal]) return null;
  if (animal === 'dog' && breed) {
    try {
      const u = await dogOfBreed(breed);
      if (u) return { url: u, source: 'dog.ceo' };
    } catch { /* fall through to a random dog */ }
  }
  const mine = own.filter((r) => r.animal === animal && https(r.url));
  for (const src of SOURCES[animal] || []) {
    try {
      const url = await src();
      if (url) return { url, source: new URL(url).hostname.replace(/^www\./, '') };
    } catch { /* try the next one */ }
  }
  if (mine.length) return { url: mine[Math.floor(Math.random() * mine.length)].url, source: 'this server' };
  return null;
}

// ---------- facts ----------
// The built-in facts live in src/listdata.js, each with an id, and a server edits its list in the list editor
// (src/listedit.js, the list `facts`): single facts off, its own added. FACTS keeps the shape it always had ({ animal:
// [fact, …] }): the animals /animal fact offers, and the facts used where no server is known.
const FACTS = {};
for (const [, animal, text] of require('./listdata').FACTS) (FACTS[animal] ||= []).push(text);
/** The nine animals a free fact service knows (asked first, unless the server has facts of its own for that animal). */
const FACT_SERVICE = ['cat', 'dog', 'fox', 'bird', 'panda', 'redpanda', 'koala', 'kangaroo', 'raccoon'];
async function serviceFact(animal) {
  try {
    if (animal === 'cat') {
      const f = (await getJson('https://catfact.ninja/fact')).fact;
      if (f && f.length < 400) return f;
    }
    if (animal !== 'cat' && FACT_SERVICE.includes(animal)) {
      const f = (await getJson(`https://some-random-api.com/animal/${animal === 'redpanda' ? 'red_panda' : animal}`)).fact;
      if (f && f.length < 400) return f;
    }
  } catch { /* use our own list */ }
  return null;
}
/**
 * A fact about an animal, or null. guildId: that server's list (the built-in facts that are on there and its own);
 * without one, the bot's own list. An animal the server gave facts of its own no longer asks the fact service (its own
 * facts would hardly ever be seen); an animal without own facts asks the service first, as before.
 */
async function fact(animal, guildId = null, channel = null) {
  let listedit = null;
  let hasOwn = false;
  if (guildId) {
    try { listedit = require('./listedit'); hasOwn = listedit.state(guildId, 'facts').own.some((x) => x.animal === animal); } catch { listedit = null; }
  }
  if (!hasOwn && FACT_SERVICE.includes(animal)) {
    const f = await serviceFact(animal);
    if (f) return f;
  }
  if (listedit) {
    try {
      const it = listedit.pick(guildId, 'facts', { where: (x) => x.animal === animal, channel });
      if (it) return it.text;
    } catch { /* the bot's own list below */ }
  }
  const list = FACTS[animal];
  return list ? list[Math.floor(Math.random() * list.length)] : null;
}

/** http.cat has a picture for most real HTTP status codes. */
const HTTP_CODES = [100, 101, 102, 103, 200, 201, 202, 203, 204, 206, 207, 300, 301, 302, 303, 304, 305, 307, 308, 400, 401, 402, 403, 404, 405, 406, 407, 408, 409, 410, 411, 412, 413, 414, 415, 416, 417, 418, 420, 421, 422, 423, 424, 425, 426, 428, 429, 431, 444, 450, 451, 495, 496, 497, 498, 499, 500, 501, 502, 503, 504, 506, 507, 508, 509, 510, 511, 521, 522, 523, 525, 530, 599];
const httpCat = (code) => (HTTP_CODES.includes(Number(code)) ? `https://http.cat/${Number(code)}.jpg` : null);

module.exports = { ANIMALS, OTHER, SOURCES, picture, fact, dogBreeds, httpCat, HTTP_CODES, FACTS, FACT_SERVICE };
