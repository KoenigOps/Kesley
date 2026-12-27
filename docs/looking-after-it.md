# Looking after Kesley

Two ways to run it, so some lines come twice here: **service** is a Linux server or a Proxmox container ([install-linux.md](install-linux.md)), **Docker** is [install-docker.md](install-docker.md). All commands are for the folder `kesley`, as the user the bot runs as. Did you log in as `root`? Then first `su - kesley` and `cd ~/kesley`. On Windows, use the Git Bash window.

## Restarting
**After every change in `.env` the bot has to start again.** Service: `sudo systemctl restart kesley`. Docker: `docker compose up -d`. (Not `docker compose restart`: that one doesn't read `.env` again.) Everybody has to log in on the website again after that: logins are only kept in memory. (`SESSION_SECRET` in `.env` signs them. You may leave it empty: then the bot makes a new one at every start.)

## Reading the log
| | Service | Docker |
|---|---|---|
| Follow it (Ctrl+C stops) | `sudo journalctl -u kesley -f` | `docker compose logs -f` |
| The last 50 lines | `sudo journalctl -u kesley -n 50 --no-pager` | `docker compose logs --tail 50` |

On the website, **Owner panel → Health** shows the bot's errors, its memory and disk, and moments in which it was slow. Each server's admins see the errors of their own server under **Bot errors**. No message text or password is in the log.

## Updating
First look at what is new: `CHANGELOG.md` in the repository says it per version.

**Service**
```bash
bash update.sh
```
It fetches the new code and its packages and restarts the service. **It worked when** the lines on your screen say `Logged in as` with the new version, and `✅` below them. When Discord is slow the first one can come a little later: look in the log.

**Docker**
```bash
git pull
docker compose up -d --build
```

Did you install from a zip? Put the new `kesley.zip` next to the folder `kesley`, and unpack it over the old one:
```bash
cd ~
unzip -o kesley.zip
cd kesley
```
Then run `bash update.sh`, or the second Docker line. Your `.env` and `data` are not in the zip, so they stay. Did the version notes say that a part of Kesley was taken out? Then delete the folder `src` before you unpack: unpacking doesn't remove old files.

`git` refuses when you changed files of Kesley yourself. [customize.md](customize.md#your-own-changes-and-updates) says how to keep both.

Then type `/botintro refresh` in Discord, in servers that use the bot introduction.

## Copies of your data
Everything Kesley knows is in one file: `data/bot.sqlite`. **Once a day the bot makes a copy of it by itself**, in `data/backups`, and keeps the last seven (`BACKUP_KEEP` in `.env`). The first one comes a minute after the first start.

Those copies are on the same disk. When the disk breaks they are gone too. So also do one of these:
- **A private Discord channel.** Make a channel that only you and the bot can see. Right-click it, **Copy Channel ID**, put that in `BACKUP_CHANNEL_ID` in `.env`, and [restart](#restarting). The bot then puts a packed copy there every day, up to about 9 MB packed. That file holds everything about everybody: keep the channel to yourself.
- **Another machine.** Copy the folder `data/backups` there now and then.

Besides the database, keep these two safe. The bot makes no copies of them:
- `.env` (your keys)
- `data/never-repeat.txt` (your word file)

A copy right now, before you do something big: on the website, **Export / import** in the menu of any server, then **Back up now**. Only you as the owner see that part. You can download the copies there too.

**Another place for your data?** `DATA_DIR` in `.env` is the folder with the database and the copies, `NEVER_REPEAT_FILE` the word file. Give full paths, like `/srv/kesley-data`. With Docker leave both as they are, and change the left side of `./data:/app/data` in `docker-compose.yml` instead.

**Don't copy `bot.sqlite` itself while the bot runs.** The newest changes are in two files beside it, and the copy can be broken. The files in `backups` are whole.

## Putting a copy back
You lose what happened after that copy was made.

1. Stop the bot. Service: `sudo systemctl stop kesley`. Docker: `docker compose stop`.
2. See which copies there are. The time in the name is UTC:
   ```bash
   ls -l data/backups
   ```
3. Keep what you have now, in case you change your mind:
   ```bash
   mkdir -p data/before
   mv data/bot.sqlite* data/before/
   ```
   This moves `bot.sqlite` and, when they are there, `bot.sqlite-wal` and `bot.sqlite-shm`. **All of them have to go.** An old `-wal` file beside another database breaks it.
4. Put the copy in its place, with the name from step 2:
   ```bash
   cp data/backups/bot-2027-01-09_18-00-00.sqlite data/bot.sqlite
   ```
   A copy from the Discord channel ends in `.gz`. Put it in `data/backups` and unpack it first: `gunzip data/backups/bot-….sqlite.gz`.
5. Start the bot. Service: `sudo systemctl start kesley`. Docker: `docker compose start`.

**It worked when** the log says `Logged in as` and your settings are back on the website. After a few good days you can delete `data/before`.

With Docker, steps 3 and 4 may need `sudo`: the folder belongs to the bot's own user. The bot makes the files its own again when it starts.

## Moving to another machine
The same token must never run in two places: the bot would answer everything twice, and write in two databases. So first stop, then start.

1. Install Kesley on the new machine up to and including step 2 of [install.md](install.md). Don't start it.
2. Stop the bot on the old machine, and keep it off. Service: `sudo systemctl disable --now kesley`. Docker: `docker compose down`.
3. Copy `.env` and the whole folder `data` to the folder `kesley` on the new machine. From the new machine that is, with your own names:
   ```bash
   scp -r you@old-machine:kesley/data you@old-machine:kesley/.env .
   ```
   Copying can open `.env` to others on that machine, so close it again: `chmod 600 .env`.
4. Start it on the new machine, step 5 of [install.md](install.md#5-start-it).
5. Does the website have a name of its own? Point that name at the new machine, and do steps 3 to 5 of [website-https.md](website-https.md) there.

Moving from the service to Docker, or back, works the same way. **From Docker to the service** needs one line more, before you start: `sudo chown -R "$USER": data`. With Docker that folder belongs to user number 1000, and that may not be you.

**It worked when** the log says `Logged in as … in` and the number of servers you had.

## Memory
200 to 300 MB is normal; with hundreds of servers it is [more](for-many-servers.md#how-big-a-machine). A big moving picture (`/image`) can take 200 to 350 MB more for a few seconds. **Owner panel → Health → Machine** shows what it uses. On a machine with 1 GB it helps to have 1 GB of swap: disk that is used when the memory is full. `free -h` shows whether there is some. No? `sudo fallocate -l 1G /swapfile && sudo chmod 600 /swapfile && sudo mkswap /swapfile && sudo swapon /swapfile` makes it, and the line `/swapfile none swap sw 0 0` in `/etc/fstab` keeps it after a restart. (In a Proxmox container you set the swap in Proxmox instead.) The service may take at most 800 MB; above that it is started again.

## Another port
The website uses port 3000. Is that taken, or do you run a second bot? Then the number has to change in every place, or logging in fails:

1. `DASHBOARD_PORT` in `.env`, for example `3001`.
2. `DASHBOARD_URL` in `.env`, when it has the number in it: `http://localhost:3001`.
3. The redirect at Discord (**OAuth2 → Redirects**): `http://localhost:3001/callback`.
4. The tunnel: `ssh -L 3001:localhost:3001 …`.
5. When you use Caddy: the number in the Caddyfile. Your `DASHBOARD_URL` and redirect have no number then, so they stay.

[Restart](#restarting) the bot afterwards.

## When something is wrong
| What you see | Why | What to do |
|---|---|---|
| `DISCORD_TOKEN is missing` | there is no `.env`, or the line is empty | step 3 of [install.md](install.md#3-fill-in-the-settings) |
| `Discord refused the token` | the token is wrong, or a new one was made since | make a new one, as the log says. Put it in `.env` on one line and restart |
| `two switches of your application are still off` | the two intents | step 1.4 of [install.md](install.md#1-make-a-discord-application) |
| `Discord can’t be reached` | no internet, or no working DNS on the machine | `curl -I https://discord.com` shows whether the machine gets out. As a service or with Docker the bot tries again by itself; started with `npm start` it stops |
| The browser says that `localhost:3000` refuses, or can't be reached | the bot isn't logged in to Discord yet (the website starts after that), or the tunnel is closed | look for `Dashboard running` in the log. Then: is the window with `ssh -L` still open? Is the number the same everywhere ([another port](#another-port))? |
| `Dashboard disabled: set CLIENT_ID and CLIENT_SECRET` | one of the two is empty | fill them in and restart. The bot itself works without the website |
| `listen EADDRINUSE` | something else already uses the port, often a second copy of the bot | stop the other one, or take [another port](#another-port) |
| `OWNER_ID is not set` | there is no owner panel, and anyone can add the bot | put your own user ID in `.env` |
| `Warning: connect.session() MemoryStore is not designed for a production environment` | a standard line of a library | nothing. The bot clears old logins itself |
| `Command left out: /…` | Discord refused one command, the others work | mostly after a change of your own: `node scripts/check-commands.js` says more |
| The bot joins a server and leaves at once | somebody else added it, or the bot can't see that it was you (it has no **View Audit Log** there): the server waits for your approval | **Owner panel → Approve**, then **Add bot** |
| `The disk is getting full`, `The disk is nearly full` in a message of the bot | what it says; below 200 MB no log entries are kept | [how big a machine](for-many-servers.md#how-big-a-machine). Keep fewer copies with `BACKUP_KEEP`, or make the disk bigger |
| `Invalid OAuth2 redirect_uri` on Discord's page | the redirect in the portal is not exactly your `DASHBOARD_URL` and `/callback` | step 1.5 of [install.md](install.md#1-make-a-discord-application) |
| `Login failed` on the website | mostly the client secret | make a new one in the portal, put it in `.env`, restart |
| Commands don't show up in Discord | Discord on your side is behind | Ctrl+R in Discord. Is `DEV_GUILD_ID` filled in? Then they are only in that server |
| Everything is answered twice | the bot runs in two places | stop one. Look for an old copy: `systemctl status kesley`, `docker compose ps` |
| `Missing Permissions`, or a role isn't given | the bot's role is too low, or misses a right | the **Setup guide** of that server says which |
| `/text`, `/snipe` or Starboard say they are off | there is no word file yet | step 4 of [install.md](install.md#4-make-the-word-file) |
| One feature does nothing | a channel, a role or a switch | **Why isn't this working?** in the menu of that server |
| The log says the database is `malformed`, or `file is not a database` | the file is damaged, for example by a full disk, or a wrong file was put there: a copy that ends in `.gz` has to be unpacked first | `df -h` for the disk, then [put a copy back](#putting-a-copy-back) |

Still stuck? Open an issue: https://github.com/KoenigOps/kesley/issues. Say what you did, what you expected, and what the log says. **Take your token, secrets and names of members out first.**

---
**Tried:** updating from a zip, putting a copy back and moving to another folder, each with the service and its settings looked at afterwards. So were the first seven rows of the table. **Not tried yet:** `git pull`, because this was written before the repository was there.
