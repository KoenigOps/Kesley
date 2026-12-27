// Writes src/dashboard/public/emoji-common.json: the common emoji of the emoji picker (about 300, no skin tones). One
// line per emoji: the emoji, then the words the search finds it by. node mkemoji.js <out file>
'use strict';
const GROUPS = {
  'Smileys': `😀 grinning smile happy
😃 smiley happy joy
😄 smile happy laugh
😁 grin beaming teeth
😆 laughing satisfied haha
😅 sweat smile relief nervous
🤣 rofl rolling laughing floor
😂 joy tears laugh crying
🙂 slight smile
🙃 upside down silly
😉 wink
😊 blush smile warm
😇 innocent angel halo
🥰 loved hearts smiling
😍 heart eyes love
🤩 star struck amazed
😘 kiss blowing heart
😋 yum tasty delicious
😛 tongue out
😜 wink tongue crazy
🤪 zany goofy crazy
🤨 raised eyebrow suspicious
🧐 monocle curious
🤓 nerd glasses
😎 cool sunglasses
🥳 party celebrate
😏 smirk
😒 unamused meh
😞 disappointed sad
😔 pensive sad
😟 worried
😕 confused
🙁 slight frown
😣 persevere
😫 tired
😩 weary
🥺 pleading puppy eyes
😢 cry tear sad
😭 sob crying loud
😤 triumph huff steam
😠 angry mad
😡 rage furious
🤬 cursing swearing symbols
🤯 mind blown exploding head
😳 flushed embarrassed
🥵 hot sweating
🥶 cold freezing
😱 scream fear shocked
😨 fearful scared
😰 anxious sweat
😥 sad relieved
🤗 hug hugging
🤔 thinking hmm
🤭 hand over mouth oops giggle
🤫 shush quiet secret
🤥 lying pinocchio
😶 no mouth silent
😐 neutral
😑 expressionless
😬 grimace awkward
🙄 eye roll
😯 hushed surprised
😮 open mouth wow
😲 astonished shocked
🥱 yawn bored tired
😴 sleeping zzz
🤤 drooling
😪 sleepy
😵 dizzy knocked out
🤐 zipper mouth secret
🥴 woozy drunk
🤢 nauseated sick
🤮 vomit sick
🤧 sneeze
😷 mask sick
🤒 thermometer ill
🤕 bandage hurt
🤑 money mouth rich
🤠 cowboy
😈 devil smiling imp
👿 devil angry imp
👻 ghost boo
💀 skull dead
☠️ skull crossbones danger
👽 alien
🤖 robot bot
💩 poop
🤡 clown
😺 cat smile
😹 cat joy
😻 cat heart eyes
🙈 see no evil monkey
🙉 hear no evil monkey
🙊 speak no evil monkey`,
  'Hands and people': `👍 thumbs up yes like ok
👎 thumbs down no dislike
👌 ok hand perfect
✌️ victory peace
🤞 fingers crossed luck
🤟 love you gesture
🤘 rock on horns metal
🤙 call me shaka
👈 point left
👉 point right
👆 point up
👇 point down
☝️ index up one
✋ raised hand stop high five
🖐️ hand fingers splayed
👋 wave hello bye
🤚 raised back of hand
🖖 vulcan spock
👏 clap applause
🙌 raised hands hooray praise
👐 open hands
🤲 palms up
🤝 handshake deal agree
🙏 pray please thanks folded hands
✍️ writing hand
💪 muscle strong flex
🫡 salute
🫶 heart hands
👀 eyes look see
👁️ eye
🧠 brain smart
👑 crown king queen
🎓 graduation cap
🙋 raising hand question
🤷 shrug dunno
🤦 facepalm
🙅 no gesture forbidden
🙆 ok gesture
💁 tipping hand info
🧑‍💻 technologist developer coder
🕵️ detective spy
👮 police officer
🥷 ninja
🧙 mage wizard
🧟 zombie
👥 people silhouettes members
👤 person silhouette member user
🫂 people hugging`,
  'Hearts and symbols': `❤️ red heart love
🧡 orange heart
💛 yellow heart
💚 green heart
💙 blue heart
💜 purple heart
🖤 black heart
🤍 white heart
🤎 brown heart
💔 broken heart
💕 two hearts
💖 sparkling heart
💗 growing heart
💘 heart arrow cupid
💝 heart ribbon gift
💯 hundred perfect score
💢 anger
💥 boom collision explosion
💫 dizzy star
💦 sweat drops water
💨 dash wind fast
💤 zzz sleep
✨ sparkles shiny new
⭐ star
🌟 glowing star
🔥 fire lit hot
⚡ zap lightning high voltage
❄️ snowflake cold
🌈 rainbow
☀️ sun sunny
🌙 moon night
☁️ cloud
☔ umbrella rain
🎉 tada party popper celebrate
🎊 confetti ball
🎈 balloon
🎁 gift present
🏆 trophy winner
🥇 gold medal first
🥈 silver medal second
🥉 bronze medal third
🏅 medal
🎖️ military medal
✅ check mark done yes green
☑️ ballot check box
✔️ check mark
❌ cross mark no wrong x
❎ cross button
⭕ circle o
🚫 prohibited forbidden no entry
⛔ no entry stop
❗ exclamation important
❓ question
‼️ double exclamation
⚠️ warning caution
🔴 red circle
🟠 orange circle
🟡 yellow circle
🟢 green circle
🔵 blue circle
🟣 purple circle
⚫ black circle
⚪ white circle
🟥 red square
🟧 orange square
🟨 yellow square
🟩 green square
🟦 blue square
🟪 purple square
⬛ black square
⬜ white square
🔺 red triangle up
🔻 red triangle down
🔶 orange diamond
🔷 blue diamond
➕ plus add
➖ minus remove
➡️ arrow right
⬅️ arrow left
⬆️ arrow up
⬇️ arrow down
🔄 arrows refresh reload
🔁 repeat loop
▶️ play
⏸️ pause
⏹️ stop
⏭️ next track skip
🔼 up button
🔽 down button
♻️ recycle
🆕 new
🆗 ok button
🆘 sos help
🔞 eighteen adult nsfw
💲 dollar sign money
#️⃣ hash number sign channel
1️⃣ one number
2️⃣ two number
3️⃣ three number
4️⃣ four number
5️⃣ five number
6️⃣ six number
7️⃣ seven number
8️⃣ eight number
9️⃣ nine number
🔟 ten number`,
  'Things': `🎫 ticket
🎟️ admission tickets
📩 envelope arrow mail ticket
✉️ envelope mail
📨 incoming envelope
📬 mailbox
📢 loudspeaker announcement
📣 megaphone announce cheer
🔔 bell notification ping
🔕 bell off muted
📌 pushpin pin
📍 round pin location
📎 paperclip attachment
🔗 link chain
📝 memo note write
✏️ pencil edit
🖊️ pen
📋 clipboard list
📄 page document
📁 folder category
📂 open folder
🗂️ dividers index
📅 calendar date
🗓️ spiral calendar event
⏰ alarm clock
⏱️ stopwatch timer
⏳ hourglass waiting
🕐 clock time
📊 bar chart stats
📈 chart up growth
📉 chart down
🔍 magnifier search
🔎 magnifier right search
🔒 lock locked closed
🔓 unlock open
🔑 key
🛡️ shield protect moderator
⚔️ crossed swords battle fight
🗡️ dagger
🔨 hammer ban
🛠️ tools hammer wrench support
🔧 wrench fix settings
⚙️ gear settings cog
🧰 toolbox
🧲 magnet
💡 light bulb idea tip
🔦 flashlight
📷 camera photo
🎥 movie camera video
🎬 clapper action
🎤 microphone sing voice
🎧 headphones music voice
🔊 speaker loud voice channel
🔇 muted speaker
🎵 music note
🎶 music notes
🎮 video game controller gaming
🕹️ joystick arcade
🎲 dice game random
🎯 dart bullseye target
🧩 puzzle piece
♟️ chess pawn
🃏 joker card
🎰 slot machine casino
💻 laptop computer
🖥️ desktop computer
⌨️ keyboard
🖱️ mouse
📱 phone mobile
💾 floppy save
💰 money bag coins
🪙 coin
💵 dollar banknote cash
💎 gem diamond
💳 credit card
🧾 receipt
🛒 shopping cart store
🏷️ label tag
🚀 rocket launch
✈️ airplane plane
🚁 helicopter
🚗 car
🚂 train
⚓ anchor ship
🚩 red flag
🏁 chequered flag finish
🏳️ white flag
🏴 black flag
🎗️ ribbon reminder
🏠 house home
🏰 castle
🗺️ map world
🌍 globe earth world
🧭 compass
⛺ tent camp
💣 bomb
🧨 firecracker
🔫 water pistol gun
🪖 military helmet
🎖 medal military
🧪 test tube experiment
🧬 dna
💊 pill
🩹 bandage
🚨 police light siren alert report
📦 package box
🗑️ wastebasket trash delete
🪪 id card
📜 scroll rules
📖 open book rules guide
📚 books
🔖 bookmark
🎨 palette art theme
🖼️ framed picture image
🧵 thread
🪄 magic wand`,
  'Food and nature': `🍕 pizza
🍔 burger hamburger
🍟 fries
🌭 hot dog
🌮 taco
🍝 spaghetti pasta lasagna
🍣 sushi
🍜 noodles ramen
🍞 bread
🧀 cheese
🥚 egg
🥓 bacon
🍗 chicken leg
🥗 salad
🍿 popcorn
🍩 doughnut donut
🍪 cookie
🎂 birthday cake
🍰 cake slice
🧁 cupcake
🍫 chocolate
🍬 candy
🍭 lollipop
🍦 ice cream
🍎 apple red
🍌 banana
🍓 strawberry
🍒 cherries
🍑 peach
🍉 watermelon
🍋 lemon
🥑 avocado
🌶️ hot pepper spicy
🥕 carrot
🌽 corn
☕ coffee tea hot drink
🍵 tea cup
🥤 cup straw soda
🍺 beer
🍻 beers cheers
🍷 wine
🥂 clinking glasses toast
🍾 champagne bottle
🐶 dog
🐱 cat
🐭 mouse animal
🐹 hamster
🐰 rabbit bunny
🦊 fox
🐻 bear
🐼 panda
🐨 koala
🐯 tiger
🦁 lion
🐮 cow
🐷 pig
🐸 frog
🐵 monkey
🐔 chicken
🐧 penguin
🐦 bird
🦆 duck
🦅 eagle
🦉 owl
🐺 wolf
🐴 horse
🦄 unicorn
🐝 bee
🐛 bug
🦋 butterfly
🐢 turtle
🐍 snake
🐙 octopus
🦈 shark
🐟 fish
🐠 tropical fish
🐳 whale
🐬 dolphin
🦀 crab
🐉 dragon
🌹 rose flower
🌸 cherry blossom flower
🌻 sunflower
🌷 tulip
🌱 seedling plant
🌲 evergreen tree
🌳 tree
🌵 cactus
🍀 four leaf clover luck
🍁 maple leaf autumn
🍄 mushroom
🎃 pumpkin halloween
🎄 christmas tree
⛄ snowman
🌊 wave water ocean
🥕 carrot vegetable`,
};
// Trimmed to about 300; any other emoji can still be typed or pasted into the field
const DROP = new Set('🤨 😟 🙁 😣 😫 😩 😥 🤥 😶 😑 😯 😲 🤤 😪 😵 🥴 🤧 🤕 👿 😹 🙉 🙊 🤟 🤙 🖐️ 🤚 👐 🤲 ✍️ 🙆 💁 👮 🧙 🧟 🫂 🤎 💘 💝 ☔ 🎖️ ❎ ⭕ ‼️ 🟧 🟨 🟪 🔺 🔻 ⏹️ ⏭️ 🔼 🔽 🆗 💲 🎟️ 📨 📬 🖊️ 📂 🗂️ 🕐 📉 🗡️ 🧰 🧲 🔦 🎬 🔇 🕹️ ♟️ 🃏 🖥️ ⌨️ 🖱️ 💾 💵 💳 🧾 🚁 🚂 ⚓ 🎗️ 🏰 🗺️ 🧭 ⛺ 🧨 🪖 🎖 🧬 🩹 🪪 🖼️ 🧵 🌭 🌮 🍝 🍣 🍜 🍞 🥓 🍗 🥗 🍰 🧁 🍬 🍭 🍌 🍒 🍑 🍉 🍋 🥑 🌶️ 🥕 🌽 🍵 🥤 🍷 🍾 🐭 🐹 🐨 🐯 🐮 🐷 🐵 🐔 🐦 🦅 🐴 🐛 🐢 🐍 🐙 🐠 🐳 🐬 🦀 🌻 🌷 🌲 🌵 🍁 🍄 ⛄ 🌊'.split(' '));
const seen = new Set(DROP); let n = 0;
const out = Object.entries(GROUPS).map(([g, text]) => ({ g, e: text.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => { const i = l.indexOf(' '); return [l.slice(0, i), l.slice(i + 1)]; }).filter(([c]) => (seen.has(c) ? false : (seen.add(c), n++, true))) }));
require('fs').writeFileSync(process.argv[2], JSON.stringify(out));
console.log(n + ' emoji, ' + JSON.stringify(out).length + ' bytes');
