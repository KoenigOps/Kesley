# Kesley on Proxmox

Kesley gets a small Debian container of its own (an LXC), without Docker inside. It runs in it as a service, just like on any Debian server. A container is enough: a whole virtual machine is not needed.

This guide makes the container. Do all of it first. After that you follow [install.md](install.md) with [install-linux.md](install-linux.md), as if the container were a server.

## 1. Fetch the Debian template
In the web page of Proxmox: click your storage (often `local`), then **CT Templates**, then **Templates**. Choose the newest `debian-13-standard`, and press **Download**. Isn't it in the list? An older Proxmox may only have `debian-12-standard`: that is fine too.

Or in the shell of the Proxmox server:
```bash
pveam update
pveam available --section system
pveam download local <the name of the debian-13-standard template from that list>
```
**It worked when** the template is in the list under **CT Templates**.

## 2. Make the container
Press **Create CT**, at the top right. Fill in:

| Part | What to fill in |
|---|---|
| Hostname | `kesley` |
| Unprivileged container | on (it is by default). Its root is then nobody special outside the container |
| Nesting | on. Without it, services in a new Debian can fail to start |
| Password | one for root, that you keep |
| Template | the Debian template |
| Disk size | 8 GB |
| Cores | 2 |
| Memory | 1024 MB |
| Swap | 1024 MB |
| Network | IPv4: **DHCP**. Then your router chooses an address that is free. Do you want it to stay the same? Reserve it for this container in the settings of your router |
| DNS | leave it as it is |

1024 MB is for the bot, the system, and the short peaks when somebody edits a moving picture. Below 512 MB it gets tight.

**It worked when** the container is in the list on the left.

## 3. Start at boot
Click the container, then **Options**, **Start at boot**, **Edit**, and tick it. Then press **Start** at the top.

## 4. Go in
Click the container, then **Console**, and log in as `root` with the password from step 2. Check that it has internet:
```bash
apt update && apt upgrade -y
```
**It worked when** this ends without a line that starts with `Err`.

The container's own address, which you need for the tunnel and for the website later:
```bash
hostname -I
```
**Does it show nothing?** Then the container has no address, and nothing can reach it. Click the container, then **Network**, `net0`, **Edit**, and look at **IPv4**: choose **DHCP**. Restart the container and try again.

**Did you choose Static instead?** Then fill in an address with `/24` behind it (like `192.168.1.50/24`), outside the range your router gives out, and the address of your router as Gateway. First type `ping 192.168.1.50` on your own computer, while the container is off: does anything answer, then that address is taken, and you need another.

**Make an ordinary user, and go in from your own computer.** Pasting a long token into the Console is hard, and you need this way in for the tunnel too. Still in the Console, as `root`, **one line at a time**:
```bash
apt install -y sudo openssh-server
adduser kesley
usermod -aG sudo kesley
```
`adduser` asks for a password and some details you may leave empty. (Paste all three at once, and it takes the next line for an answer.)

Close the Console: that was the last thing for `root`. In a terminal on your own computer, with the address from above:
```bash
ssh kesley@192.168.1.50
```
**It worked when** the line you type on begins with `kesley@kesley`, and `sudo whoami` says `root` after you typed the password of `kesley`.
- `Connection refused`: something else has this address, or the SSH server isn't there yet. Look at `hostname -I` in the Console again, and at `systemctl status ssh`.
- `sudo: command not found`, or `kesley is not in the sudoers file`: do the three lines above again as `root` in the Console, then log out here (`exit`) and in again.

From here on you do everything in this window, as `kesley`.

## 5. Install Kesley
The container is ready. Now follow [install.md](install.md), beginning with its step 1. For its steps 2 and 5 use [install-linux.md](install-linux.md). You already are an ordinary user, so skip that part.

## Good to know on Proxmox
- **Copies of the whole container:** **Datacenter → Backup → Add**, once a night, keep a week. That is on top of the bot's own copies of its database ([looking-after-it.md](looking-after-it.md#copies-of-your-data)). Put them on another disk than the container, or they are lost together.
- **Memory and disk** on the owner panel (**Health → Machine**) are those of the container, not of the whole server.
- **The website from outside** ends at your home: [website-https.md](website-https.md). Caddy goes in this same container.
- **Other people's servers too?** Then put the container on an encrypted disk: [for-many-servers.md](for-many-servers.md#encryption).
- **More room later:** the container's **Resources** has memory, cores and the size of the disk. A disk can grow, not shrink.
- Is the internet at home down? Then the bot is offline until it is back. It connects again by itself.

---
**Tried:** all of this page on a Proxmox server at home, with a Debian container, from nothing to a bot in a real Discord server, and again after a restart of the container. The computer was a Windows one, with PowerShell. **Not tried yet:** the part "Good to know on Proxmox".
