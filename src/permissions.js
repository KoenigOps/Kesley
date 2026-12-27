/**
 * Command rules set on the dashboard (Commands page).
 *
 * settings.permissions.commands:  { "<command>": { allow: [roleId], deny: [roleId], channels: [channelId] } }
 *   - allow:    if set, only members with one of these roles may use the command
 *   - deny:     members with one of these roles may never use it
 *   - channels: if set, the command only works in these channels
 * settings.commands:  { disabled: [name], cooldowns: { name: seconds }, private: [name], messages: {...} }
 *
 * Members with Manage Server (or Administrator) always pass role, channel and cooldown rules,
 * so you can't lock yourself out. A command that is switched off is off for everyone.
 */
const { perServer } = require('./servermem'); // so the bot can forget one server
const timers = require('./timers'); // repeating timers (no stacking, errors caught, stopped on shutdown)
const { PermissionFlagsBits } = require('discord.js');
const { getSettings } = require('./db');
const { text } = require('./messages');

const SNOWFLAKE = /^\d{17,20}$/;
// Right-click (Apps) commands can have spaces, like "Use this image"
const COMMAND_NAME = /^(?=.{1,32}$)[\w-]+(?: [\w-]+)*$/i;

function cleanRule(rule) {
  const ids = (v) => (Array.isArray(v) ? v : v ? [v] : []).map(String).filter((id) => SNOWFLAKE.test(id)).slice(0, 50);
  return { allow: ids(rule?.allow), deny: ids(rule?.deny), channels: ids(rule?.channels) };
}

const isEmptyRule = (r) => !r.allow.length && !r.deny.length && !r.channels.length;

const isManager = (member) => Boolean(member?.permissions?.has?.(PermissionFlagsBits.ManageGuild));
const roleSet = (member) => new Set(member?.roles?.cache ? [...member.roles.cache.keys()] : member?.roles || []);

// guildId:command:userId -> last use (ms)
const lastUse = perServer(new Map());

/** Role and channel rules. Returns null when allowed, or a message explaining why not. */
function checkCommand(interaction, commandName) {
  const s = getSettings(interaction.guildId).permissions;
  if (!s?.enabled) return null;
  const rule = s.commands?.[commandName];
  if (!rule) return null;
  const member = interaction.member;
  if (isManager(member)) return null;

  const roleIds = roleSet(member);
  const channelId = interaction.channel?.isThread?.() ? interaction.channel.parentId : interaction.channelId;
  const vars = { command: commandName };

  if (rule.channels?.length && !rule.channels.includes(channelId) && !rule.channels.includes(interaction.channelId)) {
    return text(interaction.guildId, 'commands.wrongChannel', { ...vars, channels: rule.channels.slice(0, 5).map((c) => `<#${c}>`).join(', ') });
  }
  if (rule.deny?.some((r) => roleIds.has(r))) return text(interaction.guildId, 'commands.denied', vars);
  if (rule.allow?.length && !rule.allow.some((r) => roleIds.has(r))) return text(interaction.guildId, 'commands.noRole', vars);
  return null;
}

/**
 * Module-wide limits: settings[module].allowedChannels / allowedRoles (used by Fun and Translation).
 * Returns null when allowed, or a message.
 */
function checkModuleLimits(interaction, moduleSettings) {
  if (!moduleSettings || isManager(interaction.member)) return null;
  const channels = moduleSettings.allowedChannels || [];
  const channelId = interaction.channel?.isThread?.() ? interaction.channel.parentId : interaction.channelId;
  if (channels.length && !channels.includes(channelId) && !channels.includes(interaction.channelId)) {
    return text(interaction.guildId, 'commands.wrongChannel', { command: interaction.commandName, channels: channels.slice(0, 5).map((c) => `<#${c}>`).join(', ') });
  }
  const roles = moduleSettings.allowedRoles || [];
  if (roles.length && !roles.some((r) => roleSet(interaction.member).has(r))) return text(interaction.guildId, 'commands.noRole', { command: interaction.commandName });
  return null;
}

/**
 * Everything the router checks before running a command: switched off, role/channel rules, cooldown.
 * Returns null when the command may run, or the reply text.
 */
function gateCommand(interaction, commandName, moduleSettings) {
  const c = getSettings(interaction.guildId).commands || {};
  if (c.disabled?.includes(commandName)) return text(interaction.guildId, 'commands.off', { command: commandName });
  const rule = checkCommand(interaction, commandName) || checkModuleLimits(interaction, moduleSettings);
  if (rule) return rule;

  const seconds = Number(c.cooldowns?.[commandName]) || 0;
  if (seconds > 0 && !isManager(interaction.member)) {
    const key = `${interaction.guildId}:${commandName}:${interaction.user.id}`;
    const now = Date.now();
    const last = lastUse.get(key) || 0;
    if (now - last < seconds * 1000) {
      const readyAt = last + seconds * 1000;
      return text(interaction.guildId, 'commands.cooldown', {
        command: commandName, when: `<t:${Math.ceil(readyAt / 1000)}:R>`, seconds: Math.ceil((readyAt - now) / 1000),
      });
    }
    lastUse.set(key, now);
  }
  return null;
}

/** The same without the cooldown, for a command that waited (a question, a download) and asks again before it goes on. */
function stillAllowed(interaction, commandName, moduleSettings) {
  if (getSettings(interaction.guildId).commands?.disabled?.includes(commandName)) return text(interaction.guildId, 'commands.off', { command: commandName });
  return checkCommand(interaction, commandName) || checkModuleLimits(interaction, moduleSettings);
}

/** True when this command's replies should only be visible to the person who used it. */
const isPrivate = (guildId, commandName) => Boolean(getSettings(guildId).commands?.private?.includes(commandName));

/** Clean the per-command settings that come from the dashboard. */
function cleanCommandSettings(input, knownCommands) {
  const known = (n) => COMMAND_NAME.test(n) && (!knownCommands || knownCommands.has(n));
  const names = (v) => [...new Set((Array.isArray(v) ? v : v ? [v] : []).map(String).filter(known))].slice(0, 300);
  const cooldowns = {};
  for (const [n, s] of Object.entries(input?.cooldowns || {})) {
    const sec = Math.round(Number(s));
    if (known(n) && Number.isFinite(sec) && sec > 0) cooldowns[n] = Math.min(sec, 86400);
  }
  return { disabled: names(input?.disabled), private: names(input?.private), cooldowns };
}

timers.every('command cooldowns: forget old', () => {
  const cutoff = Date.now() - 86400e3;
  for (const [k, t] of lastUse) if (t < cutoff) lastUse.delete(k);
}, 3600e3).unref();

module.exports = { checkCommand, checkModuleLimits, gateCommand, stillAllowed, isPrivate, cleanRule, isEmptyRule, cleanCommandSettings, _lastUse: lastUse };
