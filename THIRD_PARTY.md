# Third-party code and fonts

This file keeps the copyright and licence notices of code that this bot ported from other projects,
and the source of pictures that ship with the bot.
No GPL or AGPL code is used; projects under those licences gave ideas only, and are named below. Fonts and libraries installed through npm carry their own licence files in `node_modules`. They are not in this repository. One of them is
not under a permissive licence: `libvips`, the picture library inside `sharp`, comes ready-made as `@img/sharp-libvips-*` under the LGPL-3.0-or-later. The
bot only uses it as the separate library it is. Do you hand out a ready-made Docker image? Then those licences travel with it.

## Libraries for QR codes (from npm, not changed)

- **qrcode-generator** 2.0.4, MIT, Copyright (c) 2009 Kazuhiko Arase: makes the codes of `/image qr` (`src/qr.js`). “QR Code” is a registered trademark of DENSO WAVE INCORPORATED.
- **jsQR** 1.4.0, Apache License 2.0, Cosmo Wolfe: reads them.

jsQR's licence file is in `node_modules`; qrcode-generator names its licence in its `package.json` and source.

## Ported code

| What | Our code | Source | Licence |
|---|---|---|---|
| Speech bubble (`/image bubble`): a bubble template stretched over the top quarter of every frame, cut out or solid white | `src/imagetools.js` (`bubbleMask`, `bubble`) | Flux `src/operations/speech_bubble.rs` and its template `assets/image/speechbubble.png` (the image service behind assyst2), https://github.com/jacherr/flux, commit 662fbe5 | MIT, Copyright (c) 2024 James C. |
| Uncaption (`/image uncaption`): find the first row down the edge columns that is no longer white and cut every frame there | `src/imagetools.js` (`findCaptionBar`, `uncaption`) | esmBot `natives/image/uncaption.cc`, https://github.com/esmBot/esmBot, commit 5310d27 | MIT, Copyright (c) 2026 Essem |
| Squish (`/image distort`): the width follows a sine and the height a cosine (a quarter of the size around three quarters), 30 frames of 50 ms for a still picture | `src/imagefx.js` (`squish`) | esmBot `natives/image/squish.cc`, https://github.com/esmBot/esmBot, commit 5310d27 | MIT, Copyright (c) 2026 Essem |
| Slide (`/image effect`): each frame is the picture moved sideways by width × frame ÷ frames, wrapping around | `src/imagefx.js` (`motion`) | esmBot `natives/image/slide.cc`, commit 5310d27 | MIT, Copyright (c) 2026 Essem |
| Fade in (`/image effect`): the colours times frame ÷ (frames − 1), 30 frames of a still picture, played once | `src/imagefx.js` (`motion`) | esmBot `natives/image/fade.cc`, commit 5310d27 | MIT, Copyright (c) 2026 Essem |
| Magik (`/image distort`): the liquid-rescale look on a picture and on every frame of a GIF, and the 20-frame “gif-magik” (60 ms a frame, each frame melted more than the one before) | `src/imagefx.js` (`magik`, `warpField`) | Flux `src/operations/magik.rs` (`magik` and `gif_magik`), https://github.com/jacherr/flux, commit 662fbe5 | MIT, Copyright (c) 2024 James C. |

The algorithms were rewritten in JavaScript (sharp + @napi-rs/canvas); no source file was copied.
Magik: Flux and esmBot (`natives/image/magik.cc`) both carve the picture to half its size and back with the liblqr
seam carver, which sharp does not have. Our magik keeps what Flux does (which tools there are, the frame count and timing of
the GIF version) and makes the look with a random warp field of our own instead of seam carving; no liblqr code is used. The bubble shape is redrawn
with canvas paths in the units of Flux's 625 × 160 template. Flux's uncaption (Canny edges) was compared and not used.

Ideas only (no code ported): the Snapchat caption bar and the whisper caption follow esmBot's `snapchat.cc` and
`whisper.cc`; the bottom caption follows esmBot's `caption2.cc` (a bar under the picture). assyst2
(https://github.com/jacherr/assyst2, MIT, Copyright (c) 2024 James Croucher) is the bot whose `speechbubble` command uses Flux.
**Stretch** and **Wide** follow what esmBot's `stretch` and `wide` commands do (a square; a wider
picture); **Neon** is the same idea as Flux's `neon.rs` (edges with a glow), made in our own way (Sobel edges and a blur).
Glitch, magnify, shine, pat-pat and the other filters are our own code. Bloom, posterize, zoom blur, radial blur, spread and
ghost trail are effects Flux and esmBot have too; the code is our own.

### Flux (assyst2's image service)

```
MIT License

Copyright (c) 2024 James C.
Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

### assyst2 (the bot that uses Flux for its speechbubble command)

```
MIT License

Copyright (c) 2024 James Croucher

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

### esmBot

```
MIT License

Copyright (c) 2026 Essem
Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Bots and projects that gave ideas

Thank you to the people behind these. **Nothing of them is in this repository, except where the table says so:** the code, texts and
pictures here were written or made for this bot, and none of these projects or companies has anything to do with it.

| Project | What it gave the idea for | Licence |
|---|---|---|
| [Honeypot](https://github.com/RiskyMH/honeypot) by RiskyMH | The trap channels (Honeypot module): the counter in the warning, the private message, "timeout first", the daily new name | AGPL-3.0: ideas only |
| [Discord Tickets](https://github.com/discord-tickets/bot) | Tickets: forms, claiming, closing by request, ratings | GPL-3.0: ideas only |
| [Open Ticket](https://github.com/open-discord-bots/open-ticket) | Tickets: compared when choosing what a ticket should be able to do | its own licence: ideas only |
| Tickety, Ticket Tool | Ticket panels, HTTP events, the line under a ticket channel's name; both can be moved over from | closed: ideas only |
| Dyno | Moderation cases, the action log and its menu, reaction roles, forms, autoban, auto delete, starboard, giveaways | closed: ideas only |
| Arcane, MEE6 | Levels, rank cards and the leaderboard picture. The XP formula "exponential" gives the same levels, so a server can move over | closed: ideas only |
| UnbelievaBoat | Economy: cash and bank, earning commands, the shop | closed: ideas only |
| Carl-bot, MEE6 | Temporary voice channels, member counters, conditions in triggers | ideas only |
| Make it a Quote (miq.moe) | Which options a quote card has | ideas only |
| [esmBot](https://github.com/esmBot/esmBot), [assyst2](https://github.com/jacherr/assyst2) with [Flux](https://github.com/jacherr/flux) | Picture tools. Some effects are ported: see "Ported code" above | MIT |
| [DraftBot](https://github.com/Easygamer01s/DraftBot) by BastLast | The shape of Dungeon Diver's room and bounty files: see "Dungeon Diver" below | MIT |
| [mythwobble](https://github.com/nesquikm/mythwobble) by Mikhail Drapolyuk | Read for ideas for the AI game master | MIT |
| [discord-text-rpg](https://github.com/lychanl/discord-text-rpg) | Dungeon Diver: read for ideas | GPL-3.0: ideas only |
| [Dungeons Fortress Crawler](https://github.com/lpaynedev/Dungeons-Fortress-Crawler) | Dungeon Diver: danger that rises with depth, "flee" beside "leave" | none given: ideas only |

## Lists and services the bot uses while it runs

Nothing of these is in this repository. The bot asks them when a feature needs them, and their own terms apply.

| What for | Where from |
|---|---|
| Scam and adult websites (link guards), fetched once a day | [discord-phishing-links](https://github.com/nikolaischunk/discord-phishing-links), [The Block List Project](https://github.com/blocklistproject/Lists) |
| Weather | [Open-Meteo](https://open-meteo.com/) (data under CC BY 4.0) |
| Dictionary | [Free Dictionary API](https://dictionaryapi.dev/), with words from Wiktionary (CC BY-SA) |
| Currency | [Frankfurter](https://frankfurter.dev/), rates of the European Central Bank |
| Space pictures | NASA (APOD and the image library), ESA/Hubble, ESA/Webb, ESO: the credit is shown with the picture |
| Animal pictures and facts | The Cat API, The Dog API, Dog CEO, Cat as a Service, catfact.ninja, random-d.uk, randomfox.ca, bunnies.io, Some Random API, http.cat |
| Pictures in posts on X and Bluesky | [FxEmbed](https://github.com/FxEmbed/FxEmbed) |
| Translating, spotting AI text (only with your own key) | DeepL, Sapling |

## Word lists that ship with the bot

| File | What | Source | Licence |
|---|---|---|---|
| `src/wordlist-extra.txt` | 491 words for the word chain: 369 spelling variants, and 122 everyday and game words | the variants: the npm package `wordlist-english` 1.2.1, made from SCOWL (http://wordlist.aspell.net/), with rude words taken out; the rest is our own | the package MIT, Jackson Ray Hamilton; the words under SCOWL's own notice, whole in `src/wordlist-extra-LICENSE.txt` |
| `src/wordlist-everyday.txt` | 587 words for hangman and unscramble | chosen for this bot | as the bot |

The big list of the word chain is the npm package `word-list` (MIT, Copyright (c) Sindre Sorhus), installed through npm.

## Pictures that ship with the bot

| File | What | Source | Licence |
|---|---|---|---|
| `assets/pat-paw.webp` | The patting paw of `/image effect` → Pat-pat | our own drawing (`scripts/draw-pat-paw.js`) | as the bot |
| `assets/kesley/`, `src/dashboard/public/kesley/` | Kesley the cat: avatar, icons, banner and poses | made for this bot with Gemini (Google), December 2026; the banner’s letters are Montserrat | as the bot |

The squishing of the picture under the paw is our own code (`src/imagefx.js`, `patpat`).

## Fonts on pictures

| Font | Package | Licence |
|---|---|---|
| Montserrat | `@fontsource/montserrat` 5.3.0 | SIL OFL 1.1 |
| Playfair Display | `@fontsource/playfair-display` 5.3.0 | SIL OFL 1.1 |
| Caveat | `@fontsource/caveat` 5.3.0 | SIL OFL 1.1 |
| Comic Neue | `@fontsource/comic-neue` 5.3.0 | SIL OFL 1.1 |
| JetBrains Mono | `@fontsource/jetbrains-mono` 5.3.0 | SIL OFL 1.1 |
| Anton | `@fontsource/anton` 5.3.0 | SIL OFL 1.1 |
| Geist | `src/dashboard/public/fonts` | SIL OFL 1.1 |
| DejaVu Sans, DejaVu Serif | `dejavu-fonts-ttf` | Bitstream Vera / DejaVu (free) |

The fallback fonts for characters the picture's own font lacks (src/textdraw.js), and the emoji pictures:

| Font or set | Package or file | What for | Licence |
|---|---|---|---|
| Noto Sans CJK JP Regular 2.004 | `assets/fonts/NotoSansCJKjp-Regular.otf` (16.5 MB), from https://github.com/googlefonts/noto-cjk (`Sans/OTF/Japanese`); the licence text is next to it in `assets/fonts/NotoSansCJK-LICENSE.txt` | Chinese, Japanese and Korean, full-width letters, circled numbers | SIL OFL 1.1, © 2014-2021 Adobe |
| Noto Sans Math | `@fontsource/noto-sans-math` 5.3.0 | fancy letters (𝓗𝓮𝓵𝓵𝓸, 𝕳𝖊𝖑𝖑𝖔, 𝐇𝐞𝐥𝐥𝐨) and math signs | SIL OFL 1.1 |
| Noto Sans Symbols, Noto Sans Symbols 2 | `@fontsource/noto-sans-symbols` 5.3.0, `@fontsource/noto-sans-symbols-2` 5.3.0 | stars, chess pieces, dingbats and other symbols | SIL OFL 1.1 |
| Twemoji 15.0 | `@twemoji/svg` 15.0.0 (the SVG files of jdecked's Twemoji, https://github.com/jdecked/twemoji, packaged by Samuel Kopp, MIT) | Unicode emoji drawn as pictures, the look Discord uses | Graphics: **CC-BY 4.0**, Copyright 2019 Twitter, Inc and other contributors (https://creativecommons.org/licenses/by/4.0/); package: MIT, Copyright (c) 2023 Samuel Kopp |

A fallback font for each of 13 more scripts (src/textdraw.js `SCRIPTS()`), the regular weight of
each script's own subset as Fontsource 5.3 publishes it on npm (`@fontsource/noto-sans-<script>`, the `<script>-400-normal.woff2`
file), copied into `assets/fonts` as `NotoSans<Script>-Regular.woff2` (434 KB together; the copyright lines and the licence
text are in `assets/fonts/NotoSans-scripts-LICENSE.txt`). Nothing in the files is changed.

| Font | File | What for | Licence |
|---|---|---|---|
| Noto Sans Thai, Khmer, Myanmar | `NotoSansThai-Regular.woff2`, `NotoSansKhmer-Regular.woff2`, `NotoSansMyanmar-Regular.woff2` | Thai, Khmer, Burmese | SIL OFL 1.1, © 2022 The Noto Project Authors |
| Noto Sans Devanagari, Bengali, Gurmukhi, Gujarati | `NotoSansDevanagari-…`, `NotoSansBengali-…` (© 2025), `NotoSansGurmukhi-…`, `NotoSansGujarati-Regular.woff2` | Hindi, Marathi, Nepali; Bengali; Punjabi; Gujarati | SIL OFL 1.1, © 2022 The Noto Project Authors |
| Noto Sans Tamil, Telugu, Kannada, Malayalam, Sinhala | `NotoSansTamil-…`, `NotoSansTelugu-…`, `NotoSansKannada-…`, `NotoSansMalayalam-…`, `NotoSansSinhala-Regular.woff2` | Tamil, Telugu, Kannada, Malayalam, Sinhala | SIL OFL 1.1, © 2022 The Noto Project Authors |
| Noto Sans Ethiopic | `NotoSansEthiopic-Regular.woff2` | Amharic, Tigrinya | SIL OFL 1.1, © 2022 The Noto Project Authors |

**Attribution (CC-BY 4.0):** the emoji on the bot's pictures are Twemoji by Twitter, Inc and other contributors, licensed
under CC-BY 4.0. The SVG files are used as they are (each is scaled to the size it is drawn at); nothing is changed in them.
Server custom emoji are not shipped: they are downloaded from Discord's CDN when a picture shows one.

Questboard: the rules text and numbers, and the pictures.

**Rules: the System Reference Document 5.2.1.** Questboard's light rules (src/questrules.js: the six classes to level 5,
the spells, the 25 enemies, the weapons and armour) are written from the SRD 5.2.1, which is licensed under the Creative
Commons Attribution 4.0 International License. The attribution the SRD asks for, shown in `/quest rules`, on a server's
Questboard page and kept in `questrules.CREDIT`:

> This work includes material from the System Reference Document 5.2.1 (“SRD 5.2.1”) by Wizards of the Coast LLC,
> available at https://www.dndbeyond.com/srd. The SRD 5.2.1 is licensed under the Creative Commons Attribution 4.0
> International License, available at https://creativecommons.org/licenses/by/4.0/legalcode.

No other attribution to its publisher is made, and the game's trademarked name is used nowhere: the feature is called
Questboard. The rules are simplified ("light").

The AI game master: the XP value of a creature by its Challenge Rating and the XP budget per character of a
moderate-difficulty encounter at levels 1 to 5 (src/questgm.js) are from the same SRD 5.2.1 ("Combat Encounters"). The
AI model itself is not part of the bot: the bot owner runs one on a machine of their own (for example with Ollama)
and the bot only talks to its address; no model, weights or code of either is shipped.

Dungeon Diver: the shape of its data files.

**DraftBot (MIT).** The shape of Dungeon Diver's room files (`assets/questboard/rooms/*.json`: a text, choices, and per
choice several outcomes with their own text and effects) and of its bounty pool (`assets/questboard/bounties.json`: an
objective per difficulty, a reward per difficulty) follows the event and mission files of DraftBot
(https://github.com/Easygamer01s/DraftBot, a copy of BastLast's DraftBot), read for ideas on 12 Dec 2026. **No code and
no text of DraftBot is in this bot:** every room, outcome and bounty is our own writing, and the code that reads them
(src/questdive.js) was written for this bot. Its notice, kept here because the idea of the format is theirs:

> MIT License
>
> Copyright (c) 2020 BastLast
>
> Permission is hereby granted, free of charge, to any person obtaining a copy
> of this software and associated documentation files (the "Software"), to deal
> in the Software without restriction, including without limitation the rights
> to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
> copies of the Software, and to permit persons to whom the Software is
> furnished to do so, subject to the following conditions:
>
> The above copyright notice and this permission notice shall be included in all
> copies or substantial portions of the Software.
>
> THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
> IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
> FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
> AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
> LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
> OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
> SOFTWARE.

Nothing was taken from discord-text-rpg (GPL-3.0) and Dungeons Fortress Crawler (no licence): a threat
level that rises with depth, "flee" beside "leave", and buttons only some heroes see are ideas, written here from scratch.

**Room pictures: `assets/questboard/room-*.webp` (12 files, 2.8 MB).** made for this bot with Gemini on 12 Dec
2026, for Dungeon Diver (1248×832; no text, no recognisable characters, logos or real people in them). Nine are JPEG
files saved again as WebP (quality 92) at the same size in pixels; three came as WebP and are kept as they are.

**Pictures: `assets/questboard/` (15 files, 3.7 MB).** `class-<class>.webp` (six, 1248×832) and `map-<place>.webp` (nine,
1344×756) were made for this bot with Gemini on 10 Dec 2026 (no text, no recognisable characters,
logos or real people in them). They are JPEG files saved again as WebP (quality 92) at the same size in pixels;
nothing else was changed. The bot draws names, numbers and notes on them itself (src/questcards.js) with Playfair Display
and Caveat (`@fontsource`, SIL OFL 1.1) and DejaVu Sans, which the bot already used.

**Icons: `assets/emoji/actionlog/` (68 PNG files of 128 × 128 and their 52 SVG sources).** The Action Log's
icons, uploaded by the bot as its own app emojis (src/appemoji.js). The sources are **Material Symbols** by Google (the
"Rounded" style, filled, weight 600; the npm package `@material-symbols/svg-600` 0.51.0, https://github.com/google/material-design-icons),
under the **Apache License 2.0**: its text is `assets/emoji/LICENSE-material-symbols.txt`. Changes made here: each
icon is given one colour and drawn to PNG with a small margin (`scripts/emoji-build.js`); the shapes are not changed.

