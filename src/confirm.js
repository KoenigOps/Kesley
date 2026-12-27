/**
 * "Are you sure?" buttons for risky commands.
 *
 *   if (!(await confirm(i, { text: 'Ban **x**?', label: 'Ban' }))) return;
 *
 * Shows a private message with a red button and Cancel. After "yes", the command carries on:
 * a private result replaces the question, a public result is posted as a normal reply.
 * Servers can switch the question off (Bot status & privacy → "Ask before risky commands").
 */
const { ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags } = require('discord.js');
const { getSettings } = require('./db');
const { statusEmbed } = require('./reply');
const { ackUpdate, finishUpdate } = require('./ack'); // answer the press first

const pending = new Map(); // nonce -> { userId, resolve, timer }
const WAIT_MS = 60e3;

const isEphemeral = (p) => {
  if (!p || typeof p !== 'object') return false;
  const flags = [].concat(p.flags ?? []);
  return Boolean(p.ephemeral) || flags.some((f) => f === MessageFlags.Ephemeral || f === 'Ephemeral' || (typeof f === 'number' && f & 64));
};

const withoutFlags = (p) => {
  const out = typeof p === 'string' ? { content: p } : { ...p };
  delete out.flags;
  delete out.ephemeral;
  delete out.withResponse;
  delete out.fetchReply;
  if (out.components === undefined) out.components = [];
  return out;
};

/** True when risky commands should ask first on this server. */
const shouldAsk = (guildId) => getSettings(guildId).system?.confirmRisky !== false;

/**
 * Asks the member to confirm. Resolves true (go on) or false (cancelled / no answer).
 * @param {import('discord.js').ChatInputCommandInteraction} i
 * @param {{ text: string, label?: string, force?: boolean, image?: string, noNames?: boolean }} opts  force: ask even when the server switched
 *   The questions off; image: the address of a picture shown beside the question (the emoji that would go); noNames:
 *   mentions stay as they are, without the plain name and ID behind them
 */
async function confirm(i, { text, label = 'Yes, do it', force = false, image = null, noNames = false }) {
  if (!force && !shouldAsk(i.guildId)) return true;
  const nonce = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`confirm:yes:${nonce}`).setLabel(label.slice(0, 80)).setStyle(ButtonStyle.Danger),
    new ButtonBuilder().setCustomId(`confirm:no:${nonce}`).setLabel('Cancel').setStyle(ButtonStyle.Secondary),
  );
  const question = statusEmbed(`${text}\n-# This question closes in a minute.`, 'warning');
  if (image) question.setThumbnail(image);
  await i.reply({
    embeds: [question], components: [row], flags: MessageFlags.Ephemeral, ...(noNames ? { noNames } : {}),
  });

  const answer = await new Promise((resolve) => {
    const timer = setTimeout(() => {
      pending.delete(nonce);
      resolve(null);
    }, WAIT_MS);
    pending.set(nonce, { userId: i.user.id, resolve, timer });
  });

  if (!answer || answer.choice !== 'yes') {
    i.cancelled = true; // e.g. the moderation log skips commands that were cancelled
    const msg = answer ? 'Cancelled. Nothing was changed.' : 'No answer, so nothing was changed.';
    if (answer) await finishUpdate(answer.button, { embeds: [statusEmbed(msg, 'info')], components: [] }).catch(() => {});
    else await i.editReply({ embeds: [statusEmbed(msg, 'info')], components: [] }).catch(() => {});
    return false;
  }

  await finishUpdate(answer.button, { embeds: [statusEmbed('Working on it…', 'info')], components: [] }).catch(() => {});
  // From here the question message is "the reply": private results replace it, public ones are posted
  const editReply = i.editReply.bind(i);
  const followUp = i.followUp.bind(i);
  i.reply = async (p) => {
    if (isEphemeral(p)) return editReply(withoutFlags(p));
    await i.deleteReply().catch(() => {});
    const msg = await followUp(p);
    i.deleteReply = () => msg.delete(); // "delete the bot's reply after a while" now removes the public reply
    return msg;
  };
  i.deferReply = async () => undefined;
  i.afterConfirm = true; // helpers that would edit the reply should call i.reply instead
  return true;
}

/** Button handler, called by the router for customIds "confirm:yes|no:<nonce>". */
async function handleButton(interaction, [nonce]) {
  const choice = interaction.customId.split(':')[1];
  const entry = pending.get(nonce);
  if (!entry) {
    // Acknowledge first; a press that is too late (10062) gets nothing, and is not an error
    if (!(await ackUpdate(interaction).catch(() => false))) return undefined;
    return finishUpdate(interaction, { embeds: [statusEmbed('This question has expired. Run the command again.', 'warning')], components: [] }).catch(() => {});
  }
  if (entry.userId !== interaction.user.id) {
    require('./achievements').unlock(interaction, 'hands_off');
    return interaction.reply({ content: 'Only the person who ran the command can answer this.', flags: MessageFlags.Ephemeral });
  }
  clearTimeout(entry.timer);
  pending.delete(nonce);
  await ackUpdate(interaction).catch(() => false); // the press is answered first; the command goes on either way, as before
  entry.resolve({ choice, button: interaction });
  return undefined;
}

module.exports = { confirm, handleButton, shouldAsk, _pending: pending };
