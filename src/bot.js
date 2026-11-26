'use strict';

/**
 * WhatsApp connection and message routing.
 *
 * The bot logs in as a linked device of a normal WhatsApp account (the same
 * mechanism as WhatsApp Web), keeps its credentials in `SESSION_DIR`, reconnects
 * automatically and dispatches commands to the handlers through a bounded queue.
 */

const pino = require('pino');
const qrcode = require('qrcode-terminal');
const {
    default: makeWASocket,
    useMultiFileAuthState,
    fetchLatestBaileysVersion,
    DisconnectReason
} = require('@whiskeysockets/baileys');
const { log, formatKb } = require('./logger');
const { describeError } = require('./retry');
const { createQueue } = require('./queue');
const { handleStickerCommand, handleTestCommand } = require('./handlers');
const { analyzeIncomingSticker } = require('./whatsapp/inspect');

/** How many processed message ids are remembered to ignore duplicates. */
const SEEN_IDS_LIMIT = 500;

/**
 * Unwraps ephemeral / view-once envelopes so the inner payload can be read.
 *
 * @param {any} content `message.message`
 */
function unwrapContent(content) {
    let current = content;
    for (let i = 0; i < 4 && current; i++) {
        const next = current.ephemeralMessage?.message
            || current.viewOnceMessage?.message
            || current.viewOnceMessageV2?.message
            || current.viewOnceMessageV2Extension?.message;
        if (!next) break;
        current = next;
    }
    return current || null;
}

/**
 * Returns the video payload of a message, whether it was sent as a regular
 * video or as a document with a caption.
 *
 * @param {any} content `message.message`
 */
function videoOf(content) {
    const inner = unwrapContent(content);
    if (!inner) return null;
    return inner.videoMessage || inner.documentWithCaptionMessage?.message?.videoMessage || null;
}

/**
 * User-visible text of a message (caption or body). Mentions stay in the string
 * as `@...` tokens; WhatsApp also lists the JIDs in `contextInfo.mentionedJid`.
 *
 * @param {any} content `message.message`
 */
function textOf(content) {
    const inner = unwrapContent(content);
    if (!inner) return '';
    const video = videoOf(inner);
    return (inner.conversation
        || inner.extendedTextMessage?.text
        || video?.caption
        || inner.imageMessage?.caption
        || inner.documentWithCaptionMessage?.message?.documentMessage?.caption
        || '').trim();
}

/**
 * @param {any} content
 */
function contextInfoOf(content) {
    const inner = unwrapContent(content);
    if (!inner) return null;
    const video = videoOf(inner);
    return inner.extendedTextMessage?.contextInfo
        || video?.contextInfo
        || inner.imageMessage?.contextInfo
        || inner.documentWithCaptionMessage?.message?.documentMessage?.contextInfo
        || null;
}

/**
 * @param {string | undefined} jid
 */
function jidUser(jid) {
    if (!jid) return '';
    return String(jid).split('@')[0].split(':')[0];
}

/**
 * @param {any} message
 */
function isGroupChat(message) {
    const jid = message?.key?.remoteJid || '';
    return jid.endsWith('@g.us');
}

/**
 * Whether `jid` is the linked WhatsApp account (`sock.user`).
 *
 * @param {string} jid
 * @param {{ id?: string, lid?: string } | null | undefined} self
 */
function isSelfJid(jid, self) {
    if (!self || !jid) return false;
    const user = jidUser(jid);
    return [self.id, self.lid].some((own) => own && jidUser(own) === user);
}

/**
 * @param {any} message
 * @param {{ id?: string, lid?: string } | null | undefined} self
 */
function isBotMentioned(message, self) {
    const mentioned = contextInfoOf(message.message)?.mentionedJid || [];
    return mentioned.some((jid) => isSelfJid(jid, self));
}

/**
 * Caption/body without `@mentions`, lowercased, collapsed whitespace.
 *
 * @param {string} text
 */
function stripMentions(text) {
    return String(text || '').replace(/@\S+/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
}

/**
 * @param {string} text
 * @param {{ command: string, testCommand: string, debug: boolean }} config
 * @returns {'sticker' | 'test' | null}
 */
function commandKindFromText(text, config) {
    const tokens = stripMentions(text).split(' ').filter(Boolean);
    if (tokens.includes(config.command)) return 'sticker';
    if (config.debug && tokens.includes(config.testCommand)) return 'test';
    return null;
}

/**
 * Rebuilds a quoted video as a `WAMessage` that `downloadMediaMessage` can fetch.
 *
 * @param {any} message
 * @returns {{ message: any, video: any } | null}
 */
function quotedVideoOf(message) {
    const context = contextInfoOf(message.message);
    const quoted = unwrapContent(context?.quotedMessage);
    if (!quoted) return null;
    const video = videoOf(quoted);
    if (!video) return null;
    return {
        video,
        message: {
            key: {
                remoteJid: message.key.remoteJid,
                id: context.stanzaId,
                participant: context.participant,
                fromMe: false
            },
            message: quoted
        }
    };
}

/**
 * Decides whether a message is a bot command. Pure function.
 *
 * In a private chat the video caption must be the command (`!a`).
 * In a group the caption or a reply must contain the command. If
 * `groupRequireMention` is set, the bot must also be @mentioned (the linked
 * account itself may still send the command without tagging).
 *
 * @param {any} message Incoming `WAMessage`.
 * @param {{ command: string, testCommand: string, debug: boolean, groupRequireMention?: boolean }} config
 * @param {{ id?: string, lid?: string } | null} [self] `sock.user`, used to detect @mentions.
 * @returns {{ kind: 'sticker' | 'test', video: any, mediaMessage: any } | null}
 */
function parseCommand(message, config, self = null) {
    if (!message || !message.message) return null;

    const ownVideo = videoOf(message.message);
    const group = isGroupChat(message);

    if (!group) {
        const caption = (ownVideo?.caption || '').trim().toLowerCase();
        if (!ownVideo || !caption) return null;
        if (caption === config.command) return { kind: 'sticker', video: ownVideo, mediaMessage: message };
        if (config.debug && caption === config.testCommand) {
            return { kind: 'test', video: ownVideo, mediaMessage: message };
        }
        return null;
    }

    const requireMention = Boolean(config.groupRequireMention);
    const addressed = !requireMention || message.key?.fromMe || isBotMentioned(message, self);
    if (!addressed) return null;

    const ownKind = ownVideo ? commandKindFromText(ownVideo.caption || '', config) : null;
    if (ownVideo && ownKind) return { kind: ownKind, video: ownVideo, mediaMessage: message };

    const quoted = quotedVideoOf(message);
    const textKind = commandKindFromText(textOf(message.message), config);
    if (quoted && textKind) return { kind: textKind, video: quoted.video, mediaMessage: quoted.message };

    return null;
}

/**
 * Whether a message is recent. On reconnection WhatsApp replays history; old
 * commands must not be processed again.
 *
 * @param {any} message
 * @param {number} maxAgeSeconds
 * @param {number} [nowMs]
 */
function isFresh(message, maxAgeSeconds, nowMs = Date.now()) {
    return nowMs / 1000 - Number(message.messageTimestamp || 0) <= maxAgeSeconds;
}

/**
 * Remembers ids in insertion order, forgetting the oldest beyond `limit`.
 *
 * @param {number} limit
 */
function createSeenSet(limit) {
    const ids = new Set();
    return {
        /** @returns {boolean} `true` the first time an id is seen. */
        add(id) {
            if (ids.has(id)) return false;
            ids.add(id);
            if (ids.size > limit) ids.delete(ids.values().next().value);
            return true;
        }
    };
}

/**
 * Connects to WhatsApp and starts handling messages.
 *
 * @param {ReturnType<typeof import('./config').loadConfig>} config
 */
async function startBot(config) {
    const queue = createQueue(config.maxParallelJobs, {
        onQueued: (pending) => log('QUEUE', `waiting (${pending} pending)`)
    });
    const seen = createSeenSet(SEEN_IDS_LIMIT);

    const connect = async () => {
        const { state, saveCreds } = await useMultiFileAuthState(config.sessionDir);
        const { version } = await fetchLatestBaileysVersion();
        const sock = makeWASocket({
            version,
            auth: state,
            logger: pino({ level: 'silent' }),
            browser: ['Ubuntu', 'Chrome', '20.0.04']
        });
        let pairingRequested = false;

        sock.ev.on('creds.update', saveCreds);

        sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
            if (qr && config.pairingNumber && !pairingRequested) {
                pairingRequested = true;
                try {
                    const code = await sock.requestPairingCode(config.pairingNumber);
                    log('LOGIN', `Pairing code: ${code}`);
                    log('LOGIN', 'WhatsApp > Linked devices > Link a device > Link with phone number instead, then type the code.');
                } catch (error) {
                    log('ERR', `could not request a pairing code: ${describeError(error)}`);
                }
            } else if (qr && !config.pairingNumber) {
                console.clear();
                console.log('Scan this QR code with WhatsApp (Settings > Linked devices > Link a device):');
                qrcode.generate(qr, { small: true });
            }

            if (connection === 'close') {
                const status = lastDisconnect?.error?.output?.statusCode;
                log('CONNECTION', `closed (code ${status})`);
                if (status === DisconnectReason.loggedOut) {
                    log('CONNECTION', `logged out. Delete the "${config.sessionDir}" folder and start again to link a new session.`);
                    return;
                }
                log('CONNECTION', 'reconnecting...');
                connect().catch((error) => log('ERR', `reconnection failed: ${describeError(error)}`));
            } else if (connection === 'open') {
                log('CONNECTION', `linked. Send a video with the caption ${config.command} to get a sticker with sound.`);
                log('CONFIG', `max ${config.maxSeconds}s | max frames ${config.maxFrames} | audio ${config.audioKbps} kbps | ` +
                    `audio lead ${config.audioLeadMs}ms | reply ${config.replyToMessage ? 'yes' : 'no'} | ` +
                    `save files ${config.saveOutputs ? `yes (${config.outputsDir})` : 'no'} | debug ${config.debug ? 'yes' : 'no'}`);
                if (config.debug) log('CONFIG', `debug: ${config.testCommand} sends audio test variants; incoming sound stickers are analysed.`);
            }
        });

        sock.ev.on('messages.upsert', ({ messages }) => {
            for (const message of messages) {
                if (!message || !message.message || !isFresh(message, config.maxMessageAgeSeconds)) continue;

                const sticker = message.message.stickerMessage;
                if (config.debug && sticker && sticker.fileSha256) {
                    analyzeIncomingSticker(sock, message, sticker)
                        .catch((error) => log('ERR', `analysing incoming sticker: ${describeError(error)}`));
                }

                const command = parseCommand(message, config, sock.user);
                if (!command || !seen.add(message.key.id)) continue;

                const { video } = command;
                const sender = message.key.fromMe ? 'me' : (message.key.participant || message.key.remoteJid);
                log('IN', `${command.kind} command | chat=${message.key.remoteJid} | from=${sender} | ` +
                    `video=${video.seconds ?? '?'}s ${formatKb(Number(video.fileLength || 0))} ${video.width ?? '?'}x${video.height ?? '?'}`);

                const handler = command.kind === 'test' ? handleTestCommand : handleStickerCommand;
                queue.run(() => handler({ sock, config }, message, video, command.mediaMessage))
                    .catch((error) => log('ERR', `failed processing ${message.key.id} at step "${error.step || '?'}": ` +
                        `${describeError(error)}\n${error.stack || ''}`));
            }
        });
    };

    await connect();
}

module.exports = {
    startBot, parseCommand, isFresh, createSeenSet, videoOf, unwrapContent,
    isGroupChat, isBotMentioned, stripMentions
};
