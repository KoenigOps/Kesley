/**
 * The bot's own level and part of the world of each of the 194 flags of /game flag (src/quickgames.js). A level is 1
 * Easy, 2 Medium, 3 Hard (src/levels.js); a server changes a flag's level in the list editor (Games → Flags: the list's
 * `tune`). A Hard round takes its three wrong answers from the flag's own part of the world. Every code of quickgames'
 * SOVEREIGN has a line here (a test checks it).
 *
 * Easy: flags most people know. Hard: small or rarely seen countries, and flags that look much like another one.
 * Medium: the rest.
 */
const EASY = 'us gb fr de it es pt nl be ch at se no fi dk ie is pl gr tr ru ua jp cn kr in vn ca mx br ar cl au nz za eg ng ke il sa cu jm hr cz hu'.split(' ');
const HARD = ('ad li sm mc va lu md me mk ro td '
  + 'bf bi bj bw cf cg dj er ga gm gn gq gw km ls ml mr mw na ne sc sl sn ss st sz tg zm '
  + 'fj fm ki mh nr pw sb to tv vu ws '
  + 'ag bb bz dm gd kn lc vc '
  + 'bh bn bt kg kh tj tm tl la mv om qa kw ye '
  + 'hn ni sv gt sr gy py').split(' ');
const REGION_OF = {
  europe: 'ad al at ba be bg by ch cy cz de dk ee es fi fr gb ge gr hr hu ie is it li lt lu lv mc md me mk mt nl no pl pt ro rs ru se si sk sm ua va am az',
  africa: 'ao bf bi bj bw cd cf cg ci cm cv dj dz eg er et ga gh gm gn gq gw ke km lr ls ly ma mg ml mr mu mw mz na ne ng rw sc sd sl sn so ss st sz td tg tn tz ug za zm zw',
  middleeast: 'ae bh il iq ir jo kw lb om qa sa sy tr ye',
  asia: 'af bd bn bt cn id in jp kg kh kp kr kz la lk mm mn mv my np ph pk sg th tj tl tm uz vn',
  americas: 'ag bb bs bz ca cr cu dm do gd gt hn ht jm kn lc mx ni pa sv tt us vc',
  southamerica: 'ar bo br cl co ec gy pe py sr uy ve',
  oceania: 'au fj fm ki mh nr nz pg pw sb to tv vu ws',
};
const REGION_NAMES = {
  europe: 'Europe', africa: 'Africa', middleeast: 'The Middle East', asia: 'Asia', americas: 'North and Central America and the Caribbean',
  southamerica: 'South America', oceania: 'Oceania',
};
const REGION = {};
for (const [r, codes] of Object.entries(REGION_OF)) for (const c of codes.split(' ')) REGION[c] = r;
const LEVEL = {};
for (const c of Object.keys(REGION)) LEVEL[c] = 2;
for (const c of EASY) LEVEL[c] = 1;
for (const c of HARD) LEVEL[c] = 3;

/** The bot's own level of a flag (1 to 3), 2 for a code it doesn't know. */
const levelOf = (code) => LEVEL[code] || 2;
const regionOf = (code) => REGION[code] || null;

module.exports = { LEVEL, REGION, REGION_NAMES, levelOf, regionOf, _internal: { EASY, HARD, REGION_OF } };
