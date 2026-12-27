# The website at an address of its own

After this, your staff and members open Kesley's website at an address like `https://kesley.example.com`, with a lock in the browser. Without it the bot works just as well, and only you can open the website, on the machine itself or through the tunnel of [install.md](install.md#6-open-the-website).

There are two ways:

| | You need | Your address at home |
|---|---|---|
| **Caddy** (steps 1 to 7) | an address people can reach, two open ports, a name (a free one will do) | everybody can look it up |
| **[A Cloudflare Tunnel](#the-other-way-a-cloudflare-tunnel)** | a domain name of your own at Cloudflare | stays hidden, and no port is open. Also works when your provider lets homes share an address. Cloudflare stands in between, and can see what passes |

The first way is done with [Caddy](https://caddyserver.com): a small web server that stands in front of Kesley, and fetches and renews the certificate by itself. Caddy runs on the same machine as Kesley, on Debian or Ubuntu.

> **Partly not tried yet:** with Caddy, a real certificate, DuckDNS and a home router. See the end of this page.

**What you need**
- Kesley runs, and you can log in on its website ([install.md](install.md)).
- A public address that people can reach (step 1), and a name for it (step 2).
- Ports 80 and 443 of that machine free: no other web server on it.

## 1. Can people reach your machine at all?
On the machine that Kesley runs on:
```bash
curl -4 https://ifconfig.me; echo
```
That is the address the internet sees.

- **A rented server:** this is the server's own address. Go on with step 2.
- **At home:** open the page of your router and look for its internet address (WAN, or "external IP").
  - It is **the same** as the one above: good, go on.
  - It is **another one**, or it starts with `10.`, `192.168.`, `172.16.` to `172.31.` or `100.64.` to `100.127.`: your provider lets several homes share one address. Nobody can reach your machine then, and this guide can't work. Ask your provider for a public IPv4 address of your own. Many give one for free or for a small amount.

## 2. A name
**You have a domain name:** make a record at the company where you bought it: type `A`, name `kesley` (for `kesley.example.com`), value the address from step 1.

**You have none:** [DuckDNS](https://www.duckdns.org) gives you one for free.
1. Log in there and add a name, for example `mybot`. Your address is then `mybot.duckdns.org`.
2. Note the **token** at the top of that page. It is a password: whoever has it can move your name.

**Your address at home changes now and then.** Most do. With DuckDNS, let the machine tell it the new address every five minutes:
```bash
mkdir -p ~/duckdns
nano ~/duckdns/update.sh
```
Put this in it, with your own name (without `.duckdns.org`) and token:
```bash
#!/bin/sh
echo 'url="https://www.duckdns.org/update?domains=mybot&token=your-token&ip="' | curl -sS -o ~/duckdns/last.log -K -
```
```bash
chmod 700 ~/duckdns/update.sh
~/duckdns/update.sh; cat ~/duckdns/last.log; echo
(crontab -l 2>/dev/null; echo '*/5 * * * * ~/duckdns/update.sh') | crontab -
```
**It worked when** you see `OK`. `KO` means that the name or the token is wrong.

A domain of your own **and** an address that changes? Do both: give your domain a record of type `CNAME` ("this name is the same as that one"), name `kesley`, value `mybot.duckdns.org`.

**Check the name,** with yours:
```bash
getent ahostsv4 kesley.example.com
```
It has to show the address from step 1. A new name can take a while, mostly minutes.

## 3. Open the two ports
**At home:** in your router, look for "port forwarding". Send ports **80** and **443** (TCP) to the machine Kesley runs on. Give that machine a fixed address in your router first, or the rule points to nothing one day. Is your router asking for more? Internal and external port are the same number.

**A rented server:** look whether your provider has a firewall in its control panel, and allow 80 and 443 there.

**Is `ufw` on?** (`sudo ufw status` says `active`):
```bash
sudo ufw allow 80,443/tcp
```
Never open port 3000. Kesley listens there without encryption, for Caddy only.

## 4. Install Caddy
Follow [Caddy's own page](https://caddyserver.com/docs/install#debian-ubuntu-raspbian), the part **Debian, Ubuntu, Raspbian**, "Stable releases". It adds Caddy's own source, so you get updates.

**It worked when** `caddy version` answers and `systemctl status caddy` says `active (running)`.

## 5. Tell Caddy about Kesley
```bash
sudo nano /etc/caddy/Caddyfile
```
Take out everything that is in it, and put in this, with your own name:
```
kesley.example.com {
	encode zstd gzip
	reverse_proxy 127.0.0.1:3000
}
```
Check it, then use it:
```bash
sudo caddy validate --config /etc/caddy/Caddyfile
sudo systemctl reload caddy
```
**It worked when** the first command ends with `Valid configuration`. Caddy now fetches the certificate, mostly within a minute. Follow it with `sudo journalctl -u caddy -f`: a line with `certificate obtained successfully` is what you want.

## 6. Tell Kesley and Discord the new address
In `.env`, in the folder `kesley`:
```
DASHBOARD_URL=https://kesley.example.com
```
No `/` at the end. Leave `DASHBOARD_HOST` at `127.0.0.1`.

On https://discord.com/developers/applications: your application, **OAuth2**, **Redirects**. Add this one and save:
```
https://kesley.example.com/callback
```
Then restart Kesley. As a service: `sudo systemctl restart kesley`. With Docker, in the folder `kesley`: `docker compose up -d`.

## 7. Look
Open `https://kesley.example.com` **on a phone, with Wi-Fi off**. Log in. Many home routers don't let you open your own address from inside, so a computer at home may say no while the rest of the world gets in.

**It worked when** you see the lock and your servers. From now on the tunnel is no longer needed, and `http://localhost:3000` no longer logs you in: a login only works at the address in `DASHBOARD_URL`.

## The other way: a Cloudflare Tunnel
Instead of steps 1 to 5. A small program on Kesley's machine, `cloudflared`, calls Cloudflare and keeps that line open. Visitors come in over it.

1. **A domain at Cloudflare.** Buy one there (**Domain Registration** on https://dash.cloudflare.com), or move the name servers of one you have to Cloudflare. The tunnel itself is free.
2. **Make the tunnel.** In Cloudflare: **Networking → Tunnels → Create a tunnel**, name it `kesley`, choose Debian. Run the commands it shows on Kesley's machine, one at a time. One of them holds a long key: that is a password, never post it.
   **It worked when** `systemctl status cloudflared` says `active (running)` and the tunnel is **Healthy** on the website.
3. **Give it the address.** Open the tunnel, **Routes → Add route → Published application**: subdomain `kesley`, your domain, and as Service URL `http://127.0.0.1:3000`.
4. **Always with the lock.** Your domain in Cloudflare, **SSL/TLS → Edge Certificates**, **Always Use HTTPS** on. Logging in only works over https.
5. Do [step 6](#6-tell-kesley-and-discord-the-new-address) and step 7 above.

**One more look:** Kesley sends its owner a DM at a login from somewhere new, with the address of the visitor. It has to be your own (https://ifconfig.me shows it). Is it `127.0.0.1`, then Kesley takes all visitors for one person, and its limits against too many requests don't work. Then don't put a second web server between the tunnel and Kesley.

Say on your privacy page (`src/dashboard/views/privacy.ejs`) that the website runs through Cloudflare.

## When it doesn't work
| What you see | Why | What to do |
|---|---|---|
| The page doesn't load at all | nothing gets to your machine | steps 1 and 3 again. Try from a phone on mobile data |
| In Caddy's log: `challenge failed`, `timeout`, `connection refused` | the certificate can't be fetched, because port 80 or 443 is closed or the name points somewhere else | the check in step 2, then step 3 |
| `502`, or an empty page | Caddy works, Kesley doesn't answer | is Kesley running? Is the port in the Caddyfile the one in `DASHBOARD_PORT`? |
| Discord says `Invalid OAuth2 redirect_uri` | the redirect in the portal is not exactly `DASHBOARD_URL` and `/callback` | step 6. `http` and `https`, and a `/` too many, count |
| You log in, and are logged out again at once | `DASHBOARD_URL` is not the address in your browser | step 6 |

---
**Tried:** the Cloudflare Tunnel, from a Debian container at home, with a login from outside and the visitor's own address. The Caddyfile with `caddy validate`, and Caddy with a certificate of its own in front of a running Kesley, with a login. **Not tried yet:** a certificate from the internet, DuckDNS, port forwarding, and Caddy's own package (the try-out used the one in Ubuntu, version 2.6).
