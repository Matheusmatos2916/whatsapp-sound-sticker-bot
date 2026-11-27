'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseCommand, isFresh, createSeenSet } = require('../../src/bot');
const { clipDuration } = require('../../src/handlers');

const config = { command: '!a', testCommand: '!t', debug: false };
const videoWith = (caption) => ({ key: { id: '1' }, message: { videoMessage: { caption, seconds: 5 } } });

test('parseCommand recognises the sticker command case-insensitively', () => {
    const command = parseCommand(videoWith('  !A '), config);
    assert.equal(command.kind, 'sticker');
    assert.equal(command.video.seconds, 5);
});

test('parseCommand accepts videos sent as documents with a caption', () => {
    const message = { message: { documentWithCaptionMessage: { message: { videoMessage: { caption: '!a' } } } } };
    assert.equal(parseCommand(message, config).kind, 'sticker');
});

test('parseCommand ignores other messages', () => {
    assert.equal(parseCommand(videoWith('hello'), config), null);
    assert.equal(parseCommand(videoWith(undefined), config), null);
    assert.equal(parseCommand({ message: { conversation: '!a' } }, config), null);
    assert.equal(parseCommand({ message: null }, config), null);
});

test('the test command only works in debug mode', () => {
    assert.equal(parseCommand(videoWith('!t'), config), null);
    assert.equal(parseCommand(videoWith('!t'), { ...config, debug: true }).kind, 'test');
});

test('isFresh discards replayed history', () => {
    const now = 1_000_000_000;
    assert.equal(isFresh({ messageTimestamp: now / 1000 - 30 }, 120, now), true);
    assert.equal(isFresh({ messageTimestamp: now / 1000 - 300 }, 120, now), false);
    assert.equal(isFresh({}, 120, now), false);
});

test('createSeenSet detects duplicates and forgets the oldest ids', () => {
    const seen = createSeenSet(2);
    assert.equal(seen.add('a'), true);
    assert.equal(seen.add('a'), false);
    seen.add('b');
    seen.add('c');
    assert.equal(seen.add('a'), true, '"a" was evicted and counts as new again');
});

test('clipDuration uses the real length capped at the maximum', () => {
    assert.equal(clipDuration(8.4, 9, 25), 8.4);
    assert.equal(clipDuration(120, 120, 25), 25);
    assert.equal(clipDuration(null, 7, 25), 7);
    assert.equal(clipDuration(null, undefined, 25), 25);
});

const self = { id: '5511999999999:12@s.whatsapp.net', lid: '999@lid' };
const groupConfig = { ...config, groupRequireMention: true };

function groupVideo({ caption, mentionedJid, fromMe = false }) {
    return {
        key: { id: '1', remoteJid: '120363@g.us', participant: '5531888@s.whatsapp.net', fromMe },
        message: {
            videoMessage: {
                caption,
                seconds: 5,
                contextInfo: mentionedJid ? { mentionedJid } : {}
            }
        }
    };
}

test('in a group, a video caption with @mention and !a is a command', () => {
    const command = parseCommand(groupVideo({
        caption: '@Bot !A',
        mentionedJid: ['5511999999999@s.whatsapp.net']
    }), groupConfig, self);
    assert.equal(command.kind, 'sticker');
    assert.equal(command.mediaMessage.key.remoteJid, '120363@g.us');
});

test('in a group, !a without mentioning the bot is ignored when mention is required', () => {
    assert.equal(parseCommand(groupVideo({ caption: '!a' }), groupConfig, self), null);
    assert.equal(parseCommand(groupVideo({
        caption: '@Other !a',
        mentionedJid: ['5531888@s.whatsapp.net']
    }), groupConfig, self), null);
});

test('in a group, !a without a mention is converted by default', () => {
    const command = parseCommand(groupVideo({ caption: '  !A  ' }), config, self);
    assert.equal(command.kind, 'sticker');
});

test('in a group, the linked account can send !a without tagging itself', () => {
    const command = parseCommand(groupVideo({ caption: '!a', fromMe: true }), groupConfig, self);
    assert.equal(command.kind, 'sticker');
});

test('in a group, a reply that mentions the bot and says !a uses the quoted video', () => {
    const message = {
        key: { id: '2', remoteJid: '120363@g.us', participant: '5531888@s.whatsapp.net' },
        message: {
            extendedTextMessage: {
                text: '@Bot !a',
                contextInfo: {
                    mentionedJid: ['999@lid'],
                    stanzaId: 'orig-video',
                    participant: '5531888@s.whatsapp.net',
                    quotedMessage: { videoMessage: { seconds: 8 } }
                }
            }
        }
    };
    const command = parseCommand(message, groupConfig, self);
    assert.equal(command.kind, 'sticker');
    assert.equal(command.video.seconds, 8);
    assert.equal(command.mediaMessage.key.id, 'orig-video');
});

test('parseCommand still requires an exact caption in private chats', () => {
    assert.equal(parseCommand(videoWith('@Bot !a'), config, self), null);
});

const staticConfig = { ...config, staticCommand: '!s' };

test('!s on a photo or a video is a static sticker in a private chat', () => {
    const photo = { key: { id: '1' }, message: { imageMessage: { caption: ' !S ', mimetype: 'image/jpeg' } } };
    assert.equal(parseCommand(photo, staticConfig).kind, 'static');
    assert.equal(parseCommand(photo, staticConfig).image.mimetype, 'image/jpeg');
    assert.equal(parseCommand(videoWith('!s'), staticConfig).kind, 'static');
    assert.equal(parseCommand(videoWith('!a'), staticConfig).kind, 'sticker');
    assert.equal(parseCommand(photo, staticConfig).video, undefined);
});

test('a private reply that says exactly !s uses the quoted photo', () => {
    const message = {
        key: { id: '2', remoteJid: '5511888@s.whatsapp.net' },
        message: {
            extendedTextMessage: {
                text: '!s',
                contextInfo: {
                    stanzaId: 'orig-photo',
                    participant: '5511888@s.whatsapp.net',
                    quotedMessage: { imageMessage: { mimetype: 'image/jpeg', width: 800, height: 600 } }
                }
            }
        }
    };
    const command = parseCommand(message, staticConfig);
    assert.equal(command.kind, 'static');
    assert.equal(command.mediaMessage.key.id, 'orig-photo');
    assert.equal(command.image.width, 800);
});

test('in a group, !s on a photo or as a reply makes a static sticker', () => {
    const photo = {
        key: { id: '1', remoteJid: '120363@g.us', participant: '5531888@s.whatsapp.net' },
        message: { imageMessage: { caption: 'faz !s aí' } }
    };
    assert.equal(parseCommand(photo, staticConfig).kind, 'static');

    const reply = {
        key: { id: '2', remoteJid: '120363@g.us', participant: '5531888@s.whatsapp.net' },
        message: {
            extendedTextMessage: {
                text: '!s',
                contextInfo: {
                    stanzaId: 'orig-photo',
                    participant: '5531888@s.whatsapp.net',
                    quotedMessage: { imageMessage: { width: 100 } }
                }
            }
        }
    };
    const command = parseCommand(reply, staticConfig);
    assert.equal(command.kind, 'static');
    assert.equal(command.mediaMessage.key.id, 'orig-photo');
});
