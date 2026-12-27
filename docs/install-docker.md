# Kesley with Docker

This is step 2 and step 5 of [install.md](install.md). **Start there**, and come here when it sends you.

You need `git`, and Docker with Compose (the part of Docker that reads `docker-compose.yml`). On a server that is [Docker Engine](https://docs.docker.com/engine/install/), on a Mac [Docker Desktop](https://docs.docker.com/get-started/get-docker/).

> **On Windows,** with [Docker Desktop](https://docs.docker.com/get-started/get-docker/): start Docker Desktop, and install [Git for Windows](https://git-scm.com/downloads/win). It brings a window called **Git Bash**: open that from the Start menu, and type every command of these guides in there. Then they are the same as on Linux, also `nano`.

Check that all three answer with a version:
```bash
git --version
docker --version
docker compose version
```
On a server, `docker` may only listen to root: then put `sudo` in front of every `docker` line here, or [let your user use Docker](https://docs.docker.com/engine/install/linux-postinstall/).

## Step 2: put Kesley on your machine
```bash
git clone https://github.com/KoenigOps/kesley.git
cd kesley
```
Did somebody give you a `kesley.zip` instead? `unzip kesley.zip` makes the same folder `kesley`. (The zip that GitHub itself offers makes `kesley-main`: rename that to `kesley`.)

**It worked when** `ls` shows `docker-compose.yml` and `README.md`.

Now go on with [step 3 of install.md](install.md#3-fill-in-the-settings).

## Step 5: start it
In the folder `kesley`:
```bash
docker compose up -d --build
```
The first time takes a few minutes: Docker builds the bot from this folder. Then look at the log:
```bash
docker compose logs -f
```
You see the lines from [step 5 of install.md](install.md#5-start-it). Ctrl+C closes the log, the bot goes on. It also starts again by itself when the machine starts, as long as Docker does.

Now go on with [step 6 of install.md](install.md#6-open-the-website).

## Good to know with Docker
| What | How |
|---|---|
| Your settings | `.env`, in this folder. After a change: `docker compose up -d` |
| Your data | the folder `data`, next to `docker-compose.yml`. It is not inside the container, so you can throw the container away |
| Stop, start | `docker compose stop`, `docker compose start` |
| Is it running? | `docker compose ps` |
| The last lines of the log | `docker compose logs --tail 50` |
| Another port on your machine | [more than one place](looking-after-it.md#another-port) |

- **The folder `data` belongs to the bot's own user** (number 1000) after the first start. If your user has another number, put `sudo` in front when you change a file in it, like `sudo nano data/never-repeat.txt`.
- `DASHBOARD_HOST=127.0.0.1` in `.env` keeps the website on this machine, and so does leaving it empty. With `0.0.0.0` every machine that can reach this one can open it, and a firewall like `ufw` does not stop that: Docker goes around it.
- `restart: unless-stopped` starts the bot again after a crash. After `docker compose stop` it stays off.

---
**Tried:** built and started with these commands on Ubuntu 24.04. On GitHub, at every change: the image is built from the official Node image and started, on an ordinary (x64) and on an ARM machine. **Not tried yet:** Docker on Windows or a Mac, and a login on the real Discord from a Docker container (from a service it is tried).
