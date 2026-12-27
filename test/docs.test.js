'use strict';
/**
 * The guides (README.md, docs/ and the other .md files) say what is true: links lead somewhere, the settings, files,
 * scripts and commands they name are there. And the example of docs/customize.md works when it is followed to the letter.
 */
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { useBot, describe, it, assert, slow, discord, ROOT } = require('./lib');
const bot = useBot({ modules: {} });

const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8').replace(/\r\n/g, '\n');
const GUIDES = [...['README.md', 'AGENTS.md', 'CLAUDE.md', 'GEMINI.md', 'CONTRIBUTING.md', 'SECURITY.md', 'test/README.md'], ...fs.readdirSync(path.join(ROOT, 'docs')).filter((f) => f.endsWith('.md')).map((f) => `docs/${f}`)];
const all = GUIDES.map((file) => ({ file, text: read(file) }));
/** Everything between backticks: `one` and ```blocks```. */
const code = (text) => [...text.matchAll(/```[^\n]*\n([\s\S]*?)```|`([^`\n]+)`/g)].map((m) => m[1] ?? m[2]);
const without = (text) => text.replace(/```[\s\S]*?```/g, '');
/** The address GitHub gives a heading. */
const slug = (h) => h.replace(/`/g, '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s/g, '-');
const headings = (text) => new Set([...without(text).matchAll(/^#{1,6} (.+)$/gm)].map((m) => slug(m[1])));
const envKeys = [...read('.env.example').matchAll(/^([A-Z_]+)=/gm)].map((m) => m[1]);
const bot_has = () => (read('src/modules/fun.js').includes("setName('high-five')") ? 'the example is in this copy already' : false);
const wrong = (list) => assert.deepEqual([...new Set(list)], []);

describe('the guides', () => {
  it('every link leads to a file and a heading that are there', () => {
    const bad = []; let n = 0;
    for (const { file, text } of all) {
      const links = [...without(text).matchAll(/\]\(([^)\s]+)\)/g), ...without(text).matchAll(/(?:src|href)="([^"]+)"/g)].map((m) => m[1]);
      for (const link of links) {
        if (/^(https?:|mailto:)/.test(link)) continue;
        n += 1; const [to, mark] = link.split('#'); const target = to ? path.posix.join(path.posix.dirname(file), to) : file;
        if (!fs.existsSync(path.join(ROOT, target))) bad.push(`${file}: ${link}`);
        else if (mark && !headings(read(target)).has(mark)) bad.push(`${file}: no heading for ${link}`);
      }
    }
    assert.ok(n > 40, String(n)); wrong(bad);
  });
  it('every picture has words for people who can’t see it, and together they are small', () => {
    for (const { file, text } of all) for (const m of text.matchAll(/!\[([^\]]*)\]\(|<img [^>]*?alt="([^"]*)"/g)) assert.ok((m[1] ?? m[2]).length > 20, `${file}: ${m[0]}`);
    const dir = path.join(ROOT, 'docs', 'images'); assert.ok(fs.readdirSync(dir).reduce((a, f) => a + fs.statSync(path.join(dir, f)).size, 0) < 1024 * 1024);
  });
  it('every setting they name is in .env.example, and every setting there is in a guide', () => {
    const OTHER = ['EADDRINUSE', 'WARNING', 'CONFLICT', 'SERVICE', 'SELF_PRESSES', 'PERSONAL', 'ANONYMISE', 'PARTS', 'TABLES', 'WITHOUT', 'NODE_OPTIONS', 'CHROME_PATH', 'TEST_SEED', 'TEST_CLOCK'];
    const docs = all.filter((g) => g.file.startsWith('docs/')).map((g) => g.text).join('\n'); const bad = [];
    for (const { file, text } of all) for (const c of code(text)) for (const [w] of c.matchAll(/\b[A-Z]{2,}(?:_[A-Z]+)*\b(?!\.md)/g)) if ((w.includes('_') || new RegExp(`^${w}\\b`).test(c)) && w.length > 5 && !envKeys.includes(w) && !OTHER.includes(w) && !/^(CREATE|ALTER) TABLE/.test(c)) bad.push(`${file}: ${w}`);
    for (const k of envKeys) if (!new RegExp(`\`${k}\\b`).test(docs)) bad.push(`${k} is in no guide`);
    wrong(bad);
  });
  it('every setting the code reads is in .env.example', () => {
    const files = fs.readdirSync(path.join(ROOT, 'src'), { recursive: true }).filter((f) => f.endsWith('.js')); const used = new Set();
    for (const f of files) for (const m of fs.readFileSync(path.join(ROOT, 'src', f), 'utf8').matchAll(/process\.env\.([A-Z_]+)/g)) used.add(m[1]);
    wrong([...used].filter((k) => !envKeys.includes(k) && k !== 'NO_LINK_LISTS')); wrong(envKeys.filter((k) => !used.has(k)));
  });
  it('every file and every script they name is there', () => {
    const { scripts } = JSON.parse(read('package.json')); const bad = []; const MADE = /^(test\/high-five\.test\.js|data\/|docs\/images\/\*)/; // made by the reader, or by the bot
    for (const { file, text } of all) {
      for (const c of code(text)) for (const [p] of c.matchAll(/(?<![\w./@-])(?:src|test|scripts|deploy|docs|assets|\.github)\/[\w./-]*[\w/]/g)) if (!MADE.test(p) && !fs.existsSync(path.join(ROOT, p))) bad.push(`${file}: ${p}`);
      for (const [, s] of text.matchAll(/npm run ([\w:-]+)/g)) if (!scripts[s]) bad.push(`${file}: npm run ${s}`);
    }
    wrong(bad);
  });
  it('every command they name is one of Discord’s, or an address of the website', () => {
    const bad = []; const routes = bot.site.routes().map((r) => r.path);
    const NOT_YET = ['/high-five', '/event/']; // the example of docs/customize.md
    for (const { file, text } of all) for (const c of code(text)) {
      const m = /^\/([a-z][a-z-]*)((?: [a-z-]+)*)$/.exec(c); if (!m || NOT_YET.includes(`/${m[1]}`) || routes.includes(c)) continue;
      const command = discord.state.commands.find((x) => x.name === m[1]); let at = command;
      for (const w of m[2].trim().split(' ').filter(Boolean)) at = at?.options?.find((o) => o.name === w && o.type <= 2);
      if (!at) bad.push(`${file}: ${c}`);
    }
    wrong(bad);
  });
  it('the address of the project is the same everywhere', () => {
    const more = ['.github/ISSUE_TEMPLATE/bug.yml', '.github/ISSUE_TEMPLATE/idea.yml', '.github/ISSUE_TEMPLATE/config.yml'].map((file) => ({ file, text: read(file) }));
    const OURS = /github\.com\/([\w-]+\/kesley)\b/g; const names = new Set([...all, ...more].flatMap(({ text }) => [...text.matchAll(OURS)].map((m) => m[1]))); assert.equal(names.size, 1, [...names].join(', '));
  });
});

describe('the example of docs/customize.md, followed to the letter', slow, () => {
  /** What the text says, step by step: find this line and put that below, above or in its place; make a file; add at its end. */
  const steps = () => {
    const out = []; let file = null; let find = null; let what = null;
    const text = read('docs/customize.md'); const part = text.slice(text.indexOf('### Your first command'), text.indexOf('### Good to know when you go on'));
    for (const m of part.matchAll(/```(\w+)\n([\s\S]*?)```|([^`]+|`[^`\n]+`)/g)) {
      if (m[1] === 'js') { if (what === 'find') { find = m[2]; what = null; } else if (what) { out.push({ file, how: what, find, put: m[2] }); what = null; } continue; }
      if (m[1]) continue;
      const f = /^`((?:src|test)\/[\w./-]+\.js)`$/.exec(m[3]); if (f) { file = f[1]; continue; }
      for (const [re, w] of [[/find this line/, 'find'], [/right below it/, 'below'], [/right above it/, 'above'], [/in its place/, 'instead'], [/Make a new file/, 'new'], [/At the end of/, 'end']]) if (re.test(m[3])) what = w;
    }
    return out;
  };
  const copy = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kesley example '));
    for (const f of ['src', 'test', 'scripts', 'docs', 'package.json', 'CHANGELOG.md', '.env.example', 'README.md']) fs.cpSync(path.join(ROOT, f), path.join(dir, f), { recursive: true });
    for (const f of ['node_modules', 'assets']) fs.symlinkSync(path.join(ROOT, f), path.join(dir, f), 'junction');
    return dir;
  };
  const run = (dir, ...args) => { const env = { ...process.env }; delete env.NODE_TEST_CONTEXT; const r = spawnSync(process.execPath, args, { cwd: dir, encoding: 'utf8', env }); return { code: r.status, text: r.stdout + r.stderr }; };
  const follow = (dir, list) => {
    for (const s of list) {
      const p = path.join(dir, s.file); const was = s.how === 'new' ? '' : fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
      if (['below', 'above', 'instead'].includes(s.how)) assert.equal(was.split(s.find).length, 2, `this line stands once in ${s.file}: ${s.find}`);
      fs.writeFileSync(p, { new: () => s.put, end: () => was + s.put, below: () => was.replace(s.find, () => s.find + s.put), above: () => was.replace(s.find, () => s.put + s.find), instead: () => was.replace(s.find, () => s.put) }[s.how]());
    }
  };
  const there = bot_has(); // already followed in this copy: then there is nothing left to try
  it('the command and its test work, and then the setting', { skip: there }, () => {
    const count = Number(/(\d+) commands/.exec(run(ROOT, 'scripts/check-commands.js').text)[1]);
    const list = steps(); assert.deepEqual(list.map((s) => `${s.how} ${s.file}`), ['below src/modules/fun.js', 'above src/modules/fun.js', 'new test/high-five.test.js', 'below src/schema.js', 'below src/schema.js', 'instead src/modules/fun.js', 'end test/high-five.test.js']);
    const dir = copy();
    try {
      follow(dir, list.slice(2, 3)); const none = run(dir, 'test/run.js', '--one', 'high-five'); assert.equal(none.code, 1, 'the test fails without the command'); assert.match(none.text, /high-five is not registered/);
      follow(dir, list.slice(0, 2)); const check = run(dir, 'scripts/check-commands.js'); assert.equal(check.code, 0, check.text); assert.match(check.text, new RegExp(`${count + 1} commands`));
      const one = run(dir, 'test/run.js', '--one', 'high-five'); assert.equal(one.code, 0, one.text); assert.match(one.text, /2 passed/);
      follow(dir, list.slice(3)); const two = run(dir, 'test/run.js', '--one', 'high-five'); assert.equal(two.code, 0, two.text); assert.match(two.text, /3 passed/);
    } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); }
  });
});
