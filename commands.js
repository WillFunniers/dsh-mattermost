/**
 * Command entry — the pure half of the command layer.
 *
 * A command is recognised from what the user actually typed. Two forms must
 * work: `/session` and `@dsh /session`. The mention is therefore stripped
 * BEFORE the command is parsed, using the SAME pattern that `isMention` uses
 * (`@<this bot's username>\b`), so another bot's mention is never stripped and
 * never mistaken for this bot addressing the message.
 *
 * The functions below are pure and live in their own module on purpose:
 *
 *   1. the trigger decision is the part that broke in production (a command
 *      typed without a mention was silently dropped by the mention gate), and it
 *      deserves tests that do not need a running Mattermost or the DSH host;
 *   2. importing them from `index.js` pulls in `@deepseek-ai/dsh-*` peer
 *      packages, which only exist inside a DSH installation — so an offline
 *      checkout could not test the admission order at all.
 *
 * `index.js` re-exports every name below, so existing importers keep working.
 */

import { ALL_COMMAND_NAMES, COMMAND_NAMES } from './help.js'

/** Canonical command names (derived from the single metadata source). */
export const KNOWN_COMMANDS = COMMAND_NAMES

/** The mention pattern for one bot username, or null when it is unknown. */
export function mentionPattern(username) {
  if (!username) return null
  const escaped = String(username).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`@${escaped}\\b`, 'ig')
}

/** `@dsh /session` -> `/session`; a message without the mention is returned trimmed. */
export function stripMention(text, username) {
  const raw = String(text == null ? '' : text)
  const pattern = mentionPattern(username)
  return (pattern ? raw.replace(pattern, '') : raw).trim()
}

/**
 * Split a message into its command, if any.
 *
 * `known` distinguishes a real command from a `/`-prefixed chat message: only a
 * KNOWN command may bypass `requireMention`, so `/whatever` keeps obeying it.
 */
export function parseCommand(text, username) {
  const stripped = stripMention(text, username)
  const match = /^\/([A-Za-z0-9_-]+)\s*/.exec(stripped)
  if (!match) return { stripped, command: null, rest: stripped, known: false }
  const command = match[1].toLowerCase()
  return {
    stripped,
    command,
    rest: stripped.slice(match[0].length).trim(),
    known: ALL_COMMAND_NAMES.includes(command),
  }
}

/**
 * Decide whether one inbound post may proceed.
 *
 * Rules, in the order the production defect got wrong:
 *   - a DM always passes (unchanged);
 *   - a `freeResponseChannels` entry always passes (unchanged);
 *   - a mention always passes (unchanged);
 *   - a KNOWN command passes WITHOUT a mention, because `/session` is an
 *     explicit instruction, not ambient chatter — but only when the channel is
 *     served by exactly one bot, so two bots can never both answer one command;
 *   - everything else still obeys `requireMention`.
 */
export function decideTrigger({ isDirect, free, mentioned, requireMention, command, ambiguousChannel }) {
  // `bareCommand` means the bypass actually stood in for a mention — not merely
  // that it was available.
  const bareCommand = Boolean(command && command.known)
    && !isDirect && !free && !ambiguousChannel && !mentioned
  const triggered = Boolean(isDirect || free || mentioned || bareCommand)
  const mentionBlocked = Boolean(
    !isDirect && !free && requireMention !== false && !mentioned && !bareCommand,
  )
  return { triggered, mentionBlocked, bareCommand, allowed: triggered && !mentionBlocked }
}

/**
 * The whole inbound admission decision, in one order.
 *
 * The order is the contract: identity and authorization come FIRST, so a bare
 * command can never enter before them — `/session` bypasses the mention
 * requirement, never the user or channel checks.
 */
export function admitInbound({
  isSystem, isOwn, channelAllowed, authorized,
  isDirect, free, mentioned, requireMention, command, ambiguousChannel,
}) {
  if (isSystem) return { allowed: false, reason: 'system' }
  if (isOwn) return { allowed: false, reason: 'own' }
  if (!channelAllowed) return { allowed: false, reason: 'channel' }
  if (!authorized) return { allowed: false, reason: 'unauthorized' }
  const gate = decideTrigger({ isDirect, free, mentioned, requireMention, command, ambiguousChannel })
  if (!gate.triggered) return { allowed: false, reason: 'trigger', gate }
  if (gate.mentionBlocked) return { allowed: false, reason: 'mention', gate }
  return { allowed: true, reason: 'ok', gate }
}
