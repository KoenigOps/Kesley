# Security

**Did you find a hole?** Please don't open an issue: everybody can read it. Report it in private, on GitHub: [**Report a vulnerability**](https://github.com/KoenigOps/kesley/security/advisories/new) (also under the tab **Security**).

Say what somebody could do with it, and how you did it. Leave out real names and data of others.

Kesley is a project for free time. You get an answer as soon as somebody is there, without a promise how soon. Only the newest version gets repairs.

**What counts:** reading or changing something without the right to do it, on the website or in Discord; making the bot say or do what it must not; getting at the token, the database or somebody else's login.

## Running it safely
- Keep `.env` and the folder `data` to yourself. Whoever has the token is the bot.
- Is your token out? **Reset Token** on the page **Bot** at https://discord.com/developers/applications, put the new one in `.env`, and [restart](docs/looking-after-it.md#restarting). Do the same with the client secret. The restart also ends every login on the website.
- Never open port 3000 to the internet. Use [docs/website-https.md](docs/website-https.md).
- Don't give the bot Administrator. It doesn't need it, and it warns you when it gets it.
- Install updates, of Kesley and of your machine.
