'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { proto } = require('@whiskeysockets/baileys');
const { parseRawFields, findBytesField, findVarint } = require('../../src/protobuf');
const { embeddedAudioSize, encodeEmbeddedAudio, locateSoundSticker } = require('../../src/whatsapp/send');
const { readStickerAudio, stickerPayloads } = require('../../src/whatsapp/inspect');
const {
    STICKER_AUDIO_FIELD, STICKER_AUDIO_TAG, STICKER_PREMIUM_FIELD, STICKER_EMOJI_FIELD, SOUND_STICKER_EMOJI,
    MESSAGE_AUDIO_STICKER_FIELD, MESSAGE_STICKER_FIELD, attachAudio, detachAudio, installStickerAudioPatch
} = require('../../src/sticker-audio-patch');

installStickerAudioPatch(proto);

const sha = Buffer.alloc(32, 7);
const audioBytes = () => proto.Message.AudioMessage.encode(
    proto.Message.AudioMessage.create({ seconds: 9, fileLength: 1234, ptt: true, mimetype: 'audio/ogg; codecs=opus' })).finish();
const encodeSticker = (fileSha256) => Buffer.from(proto.Message.StickerMessage.encode(
    proto.Message.StickerMessage.create({ fileSha256, isAnimated: true, width: 512, height: 512 })).finish());

test('the audio field tag is field 26 with wire type 2 and the envelope is field 134', () => {
    assert.equal(STICKER_AUDIO_FIELD, 26);
    assert.equal(STICKER_AUDIO_TAG, 210);
    assert.equal(MESSAGE_AUDIO_STICKER_FIELD, 134);
    assert.equal((MESSAGE_AUDIO_STICKER_FIELD << 3) | 2, 1074);
    assert.equal(STICKER_PREMIUM_FIELD, 24);
    assert.equal(STICKER_EMOJI_FIELD, 25);
});

test('a registered sticker is encoded with the audio in field 26', () => {
    const audio = audioBytes();
    attachAudio(sha, audio);
    try {
        const fields = parseRawFields(encodeSticker(sha));
        const field = findBytesField(fields, STICKER_AUDIO_FIELD);
        assert.ok(field, 'field 26 must be present');
        assert.deepEqual(Buffer.from(field.payload), Buffer.from(audio));
        assert.equal(findVarint(fields, STICKER_PREMIUM_FIELD), 0);
        assert.equal(findBytesField(fields, STICKER_EMOJI_FIELD).payload.toString('utf8'), SOUND_STICKER_EMOJI);
    } finally {
        detachAudio(sha);
    }
});

test('other stickers are left untouched', () => {
    attachAudio(sha, audioBytes());
    try {
        const other = encodeSticker(Buffer.alloc(32, 1));
        assert.equal(findBytesField(parseRawFields(other), STICKER_AUDIO_FIELD), undefined);
    } finally {
        detachAudio(sha);
    }
    assert.equal(findBytesField(parseRawFields(encodeSticker(sha)), STICKER_AUDIO_FIELD), undefined,
        'after detaching, the sticker is encoded without audio');
});

test('installing the patch twice does not embed the audio twice', () => {
    installStickerAudioPatch(proto);
    attachAudio(sha, audioBytes());
    try {
        const fields = parseRawFields(encodeSticker(sha)).filter((f) => f.field === STICKER_AUDIO_FIELD);
        assert.equal(fields.length, 1);
    } finally {
        detachAudio(sha);
    }
});

test('a full Message is wrapped as 134 → 1 → sticker → 26 and keeps the other fields', () => {
    const audio = audioBytes();
    attachAudio(sha, audio);
    try {
        const message = proto.Message.create({
            stickerMessage: { fileSha256: sha, isAnimated: true, width: 512, height: 512, mimetype: 'image/webp' },
            messageContextInfo: { messageAddOnDurationInSecs: 9 }
        });
        const encoded = Buffer.from(proto.Message.encode(message).finish());
        const top = parseRawFields(encoded);

        assert.equal(findBytesField(top, MESSAGE_STICKER_FIELD), undefined, 'the sticker must not stay at the top level');
        assert.equal(findVarint(parseRawFields(findBytesField(top, 35).payload), 5), 9, 'messageContextInfo stays outside field 134');
        assert.equal(embeddedAudioSize(encoded), audio.length);

        const located = locateSoundSticker(encoded);
        const stickerFields = parseRawFields(located.sticker.payload);
        assert.equal(findVarint(stickerFields, 13), 1, 'isAnimated');
        assert.equal(findVarint(stickerFields, 7), 512, 'width');
        assert.equal(findVarint(stickerFields, 6), 512, 'height');
        assert.equal(findBytesField(stickerFields, 5).payload.toString('utf8'), 'image/webp');
        assert.equal(findVarint(stickerFields, STICKER_PREMIUM_FIELD), 0);
        assert.equal(findBytesField(stickerFields, STICKER_EMOJI_FIELD).payload.toString('utf8'), SOUND_STICKER_EMOJI);
        assert.deepEqual(Buffer.from(located.audio.payload), Buffer.from(audio));

        const decodedSticker = proto.Message.StickerMessage.decode(located.sticker.payload);
        assert.equal(decodedSticker.isAnimated, true);
        assert.equal(Buffer.from(decodedSticker.fileSha256).equals(sha), true);
        const decodedAudio = proto.Message.AudioMessage.decode(located.audio.payload);
        assert.equal(decodedAudio.seconds, 9);
        assert.equal(Number(decodedAudio.fileLength), 1234);
        assert.equal(Object.prototype.hasOwnProperty.call(decodedAudio, 'ptt'), true, 'this fixture sets ptt');

        const incoming = readStickerAudio(stickerPayloads(encoded)[0]);
        assert.equal(incoming.key, sha.toString('base64'));
        assert.deepEqual(incoming.audio, { seconds: 9, bytes: 1234, ptt: 1 });

        const relayed = proto.Message.create({
            deviceSentMessage: {
                destinationJid: '15550001111@s.whatsapp.net',
                message: proto.Message.create({ stickerMessage: { fileSha256: sha, isAnimated: true } })
            }
        });
        const relayedBytes = Buffer.from(proto.Message.encode(relayed).finish());
        const deviceSent = findBytesField(parseRawFields(relayedBytes), 31);
        const nested = findBytesField(parseRawFields(deviceSent.payload), 2);
        assert.equal(embeddedAudioSize(nested.payload), audio.length, 'the sender copy is wrapped the same way');
        assert.equal(findBytesField(parseRawFields(nested.payload), MESSAGE_STICKER_FIELD), undefined);
    } finally {
        detachAudio(sha);
    }
    const plain = Buffer.from(proto.Message.encode(proto.Message.create({ stickerMessage: { fileSha256: sha } })).finish());
    assert.equal(embeddedAudioSize(plain), null);
    assert.ok(findBytesField(parseRawFields(plain), MESSAGE_STICKER_FIELD), 'a sticker without audio stays a normal sticker');
    assert.equal(findBytesField(parseRawFields(plain), MESSAGE_AUDIO_STICKER_FIELD), undefined);
});

test('the embedded AudioMessage omits ptt and keeps a sidecar only when the upload has one', () => {
    const mediaKey = Buffer.alloc(32, 3);
    const fileSha256 = Buffer.alloc(32, 4);
    const fileEncSha256 = Buffer.alloc(32, 5);
    const waveform = Uint8Array.from({ length: 64 }, (_, i) => i);
    const sidecar = Buffer.alloc(10, 9);
    const base = {
        url: 'https://mmg.whatsapp.net/v/audio',
        fileSha256,
        fileLength: 4321,
        mediaKey,
        fileEncSha256,
        directPath: '/v/t62.7117/audio',
        mediaKeyTimestamp: 1700000000,
        ptt: true
    };

    const withoutSidecar = parseRawFields(Buffer.from(encodeEmbeddedAudio(base, { seconds: 4, waveform })));
    assert.equal(findBytesField(withoutSidecar, 2).payload.toString('utf8'), 'audio/ogg; codecs=opus');
    assert.equal(findVarint(withoutSidecar, 5), 4);
    assert.equal(findVarint(withoutSidecar, 6), null, 'ptt must be absent, even if the upload object says true');
    assert.equal(findBytesField(withoutSidecar, 18), undefined);
    assert.equal(findBytesField(withoutSidecar, 19).length, 64);
    assert.equal(findBytesField(withoutSidecar, 7).length, 32);
    assert.equal(findBytesField(withoutSidecar, 8).length, 32);

    const withSidecar = parseRawFields(Buffer.from(encodeEmbeddedAudio(
        { ...base, streamingSidecar: sidecar }, { seconds: 4, waveform })));
    assert.deepEqual(Buffer.from(findBytesField(withSidecar, 18).payload), sidecar);
    assert.equal(findVarint(withSidecar, 6), null);
});
