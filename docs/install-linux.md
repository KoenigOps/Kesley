# Kesley on a Debian or Ubuntu server

This is step 2 and step 5 of [install.md](install.md). **Start there**, and come here when it sends you.

For Debian 12 or 13 and Ubuntu 22.04 or 24.04. You type everything on the server. Usually you get there from a terminal on your own computer (on Windows: PowerShell), with the name and address your provider gave you:
```bash
ssh you@your-server
```
The bot runs as a service: it starts with the machine and starts again after a crash.

## Step 2: put Kesley on your machine
**An ordinary user.** The bot must not run as root. Type `whoami`. Does it say `root`? Then make a user and become that user. Type these **one at a time**: `adduser` asks questions, and would take the next line for an answer.
```bash
apt update && apt install -y sudo
adduser kesley
usermod -aG sudo kesley
su - kesley
```
`adduser` asks for a password and some details you may leave empty. From here on you are `kesley`, and `sudo` asks for that password. Type `sudo whoami` to see if it works: it says `root`.

**Did you leave, and come back later as `root`?** Then first become `kesley` again and go to the folder: `su - kesley`, and `cd ~/kesley`. That counts for every command in these guides.

**The tools and Node.js 22:**
```bash
sudo apt update
sudo apt install -y ca-certificates curl git unzip openssl nano
curl -fsSL https://deb.nodesource.com/setup_22.x -o nodesource_setup.sh
sudo -E bash nodesource_setup.sh
sudo apt install -y nodejs
node -v
```
**It worked when** `node -v` says `v22.` and something. The Node.js in Debian and Ubuntu itself is too old, which is why it comes from [NodeSource](https://github.com/nodesource/distributions). Take 22, also when there is something newer: the database part of Kesley has no ready-made build for newer ones yet.

**Kesley itself:**
```bash
cd ~
git clone https://github.com/KoenigOps/kesley.git
cd kesley
npm install --omit=dev
```
Did somebody give you a `kesley.zip` instead? Send it to the server from your own computer (`scp kesley.zip you@your-server:`), put it in the home folder of `kesley`, `unzip kesley.zip`, and go on from `cd kesley`. (The zip that GitHub itself offers makes `kesley-main`: rename that to `kesley`.)

**It worked when** npm says a line like `added 166 packages`. Lines about "funding" after it are fine. A few warnings are fine, a line with `npm error` is not.

Now go on with [step 3 of install.md](install.md#3-fill-in-the-settings).

## Step 5: start it
First once by hand, so you see what it says:
```bash
npm start
```
You see the lines from [step 5 of install.md](install.md#5-start-it). Stop it with Ctrl+C.

Then as a service. Run this as your ordinary user, without `sudo` in front. It asks for your password:
```bash
bash deploy/install-service.sh
```
The service is called `kesley`. Look at its log:
```bash
sudo journalctl -u kesley -f
```
**It worked when** it says `Logged in as`. Ctrl+C closes the log, the bot goes on.

Now go on with [step 6 of install.md](install.md#6-open-the-website).

## Good to know on Linux
| What | How |
|---|---|
| Your settings | `.env`, in the folder `kesley`. After a change: `sudo systemctl restart kesley` |
| Your data | the folder `data`, in the folder `kesley` |
| Stop, start | `sudo systemctl stop kesley`, `sudo systemctl start kesley` |
| Is it running? | `systemctl status kesley` (Q closes it) |
| The last lines of the log | `sudo journalctl -u kesley -n 50 --no-pager` |
| See the service file before you install it | `bash deploy/install-service.sh --print` |
| Take the service away | `sudo systemctl disable --now kesley`, then `sudo rm /etc/systemd/system/kesley.service` |

- **Don't move or rename the folder** once the service is installed: the service knows it by its place. If you did, run `bash deploy/install-service.sh` again.
- **Two bots on one machine:** give the second a folder of its own, an application and a `.env` of its own with [another port](looking-after-it.md#another-port), and install it with `SERVICE=mybot bash deploy/install-service.sh`. From then on its service is called `mybot`: write that instead of `kesley` in every `systemctl` and `journalctl` line, and update it with `SERVICE=mybot bash update.sh`.
- The service may use at most 800 MB of memory, far more than the bot needs. It is in `deploy/kesley.service`.
- The log of the whole machine can grow large on a small disk. `deploy/journald-kesley.conf` keeps it under 200 MB; how to install it is at the top of that file.

---
**Tried:** everything here as written on Ubuntu 24.04, as an ordinary user, with the service, a restart and a crash. Also on Debian in a Proxmox container, with NodeSource's own script and the real Discord. On GitHub, at every change: Debian 12, Debian 13 and Ubuntu 24.04 from nothing. **Not tried yet:** `git clone` of a public copy, and Ubuntu 22.04.
