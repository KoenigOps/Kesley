/**
 * Builds a self-contained HTML transcript of a channel (looks a bit like Discord).
 * Open the downloaded .html file in any browser.
 */
const fmt = require('./fmt'); // shared, kept formatters
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** Very small Discord-markdown → HTML (input is escaped first). */
function markdown(text, resolve) {
  let s = esc(text);
  const blocks = [];
  s = s.replace(/```(?:\w+\n)?([\s\S]*?)```/g, (_, code) => `\u0000${blocks.push(`<pre>${code}</pre>`) - 1}\u0000`);
  s = s.replace(/`([^`\n]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
    .replace(/__([^_]+)__/g, '<u>$1</u>')
    .replace(/\*([^*\n]+)\*/g, '<i>$1</i>')
    .replace(/~~([^~]+)~~/g, '<s>$1</s>')
    .replace(/^&gt; (.*)$/gm, '<blockquote>$1</blockquote>')
    .replace(/&lt;@!?(\d+)&gt;/g, (_, id) => `<span class="mention">@${esc(resolve.user(id))}</span>`)
    .replace(/&lt;@&amp;(\d+)&gt;/g, (_, id) => `<span class="mention">@${esc(resolve.role(id))}</span>`)
    .replace(/&lt;#(\d+)&gt;/g, (_, id) => `<span class="mention">#${esc(resolve.channel(id))}</span>`)
    .replace(/&lt;t:(\d+)(?::\w)?&gt;/g, (_, t) => `<span class="ts">${new Date(Number(t) * 1000).toUTCString()}</span>`)
    .replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1" target="_blank" rel="noopener">$1</a>')
    .replace(/\n/g, '<br>');
  return s.replace(/\u0000(\d+)\u0000/g, (_, n) => blocks[Number(n)]);
}

async function fetchAll(channel, limit = 1000) {
  const all = [];
  let before;
  while (all.length < limit) {
    const batch = await channel.messages.fetch({ limit: 100, before });
    if (!batch.size) break;
    all.push(...batch.values());
    before = batch.last().id;
  }
  return all.reverse();
}

/**
 * @param channel  text channel or thread
 * @param info     extra header lines, e.g. { 'Opened by': 'name', ... }
 */
async function buildHtmlTranscript(channel, info = {}) {
  const messages = await fetchAll(channel);
  const guild = channel.guild;
  const resolve = {
    user: (id) => guild.members.cache.get(id)?.displayName || channel.client.users.cache.get(id)?.username || id,
    role: (id) => guild.roles.cache.get(id)?.name || id,
    channel: (id) => guild.channels.cache.get(id)?.name || id,
  };

  const rows = messages.map((m) => {
    const name = m.member?.displayName || m.author.username;
    const color = m.member?.displayHexColor && m.member.displayHexColor !== '#000000' ? m.member.displayHexColor : '#f2f3f5';
    const embeds = m.embeds.map((e) => `
      <div class="embed" style="border-color:${e.hexColor || '#4e5058'}">
        ${e.author?.name ? `<div class="e-author">${esc(e.author.name)}</div>` : ''}
        ${e.title ? `<div class="e-title">${esc(e.title)}</div>` : ''}
        ${e.description ? `<div class="e-desc">${markdown(e.description, resolve)}</div>` : ''}
        ${e.fields.map((f) => `<div class="e-field"><div class="e-fname">${esc(f.name)}</div><div>${markdown(f.value, resolve)}</div></div>`).join('')}
        ${e.image?.url ? `<img class="att" src="${esc(e.image.url)}" alt="">` : ''}
        ${e.footer?.text ? `<div class="e-foot">${esc(e.footer.text)}</div>` : ''}
      </div>`).join('');
    const files = m.attachments.map((a) => (a.contentType?.startsWith('image/')
      ? `<a href="${esc(a.url)}" target="_blank"><img class="att" src="${esc(a.url)}" alt="${esc(a.name)}"></a>`
      : `<a class="file" href="${esc(a.url)}" target="_blank">📎 ${esc(a.name)}</a>`)).join('');
    return `
    <div class="msg">
      <img class="avatar" src="${esc(m.author.displayAvatarURL({ size: 64 }))}" alt="">
      <div class="body">
        <div><span class="name" style="color:${color}">${esc(name)}</span>${m.author.bot ? '<span class="bot">BOT</span>' : ''}
          <span class="time">${fmt.localeString(new Date(m.createdTimestamp), 'en-GB', { timeZone: 'UTC' })} UTC</span></div>
        ${m.content ? `<div class="content">${markdown(m.content, resolve)}</div>` : ''}
        ${embeds}${files}
      </div>
    </div>`;
  }).join('');

  const infoHtml = Object.entries(info).filter(([, v]) => v).map(([k, v]) => `<div><b>${esc(k)}:</b> ${esc(v)}</div>`).join('');
  const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Transcript #${esc(channel.name)}</title>
<style>
body{margin:0;background:#313338;color:#dbdee1;font:15px/1.4 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
header{background:#2b2d31;padding:18px 24px;border-bottom:1px solid #1e1f22}header h1{margin:0 0 6px;font-size:20px;color:#f2f3f5}
.info{display:flex;flex-wrap:wrap;gap:4px 20px;color:#b5bac1;font-size:14px}
main{padding:12px 8px 40px;max-width:1000px}
.msg{display:flex;gap:14px;padding:6px 16px}.msg:hover{background:#2e3035}
.avatar{width:40px;height:40px;border-radius:50%;flex:none;margin-top:2px}
.name{font-weight:600}.bot{background:#5865f2;color:#fff;font-size:10px;border-radius:3px;padding:1px 4px;margin-left:6px;vertical-align:middle}
.time{color:#949ba4;font-size:12px;margin-left:8px}.content{white-space:normal;word-wrap:break-word}
.mention{background:rgba(88,101,242,.3);color:#c9cdfb;border-radius:3px;padding:0 2px}
code{background:#1e1f22;border-radius:3px;padding:1px 4px}pre{background:#1e1f22;border-radius:4px;padding:8px;white-space:pre-wrap}
blockquote{margin:2px 0;padding-left:10px;border-left:4px solid #4e5058}a{color:#00a8fc}
.embed{background:#2b2d31;border-left:4px solid;border-radius:4px;padding:8px 12px;margin-top:6px;max-width:520px}
.e-author{font-size:13px;font-weight:600}.e-title{font-weight:700;color:#f2f3f5;margin:2px 0}.e-field{margin-top:6px}.e-fname{font-weight:600;color:#f2f3f5}
.e-foot{font-size:12px;color:#949ba4;margin-top:6px}.att{max-width:400px;max-height:300px;border-radius:6px;margin-top:6px;display:block}
.file{display:inline-block;margin-top:6px;background:#2b2d31;padding:8px 12px;border-radius:6px}
footer{color:#949ba4;font-size:12px;padding:0 24px 24px}
</style></head><body>
<header><h1>#${esc(channel.name)}</h1><div class="info"><div><b>Server:</b> ${esc(guild.name)}</div>${infoHtml}<div><b>Messages:</b> ${messages.length}</div></div></header>
<main>${rows || '<p style="padding:16px">No messages.</p>'}</main>
<footer>Transcript generated ${new Date().toUTCString()}. Images are loaded from Discord and may stop working after some time.</footer>
</body></html>`;
  return Buffer.from(html, 'utf8');
}

module.exports = { buildHtmlTranscript, markdown, esc };
