'use strict';

/**
 * Sound stickers.
 *
 * Current WhatsApp clients (the ones that play a sticker's sound on Android and
 * iOS) do not send a bare `StickerMessage`. Captured messages and the send path
 * confirmed in WhiskeySockets/Baileys#2932 use one envelope:
 *
 *   Message
 *     └── 134 audioStickerMessage (FutureProofMessage, wire type 2)
 *           └── 1 message
 *                 └── 26 stickerMessage
 *                       ├── known sticker fields
 *                       ├── 24 premium = 0
 *                       ├── 25 emoji (optional; real clients send one UTF-8 emoji)
 *                       └── 26 AudioMessage
 *
 * Baileys' schema stops before field 134 and has no sticker fields 24–26, so
 * those bytes are appended here. The in-memory message stays a `stickerMessage`:
 * `relayMessage` looks at that object to set `mediatype="sticker"`. Only the
 * bytes on the wire are rewritten, and only for a sticker whose audio was
 * registered. Every other message is encoded exactly as Baileys encodes it.
 */

const { log } = require('./logger');

/** Field number of the embedded audio inside `StickerMessage`. */
const STICKER_AUDIO_FIELD = 26;

/** Protobuf tag for field 26 with wire type 2 (length-delimited): (26 << 3) | 2. */
const STICKER_AUDIO_TAG = (STICKER_AUDIO_FIELD << 3) | 2;

/** `premium` flag. It is 0 on every sound sticker captured from official clients. */
const STICKER_PREMIUM_FIELD = 24;
const STICKER_PREMIUM_TAG = (STICKER_PREMIUM_FIELD << 3) | 0;

/** Associated emoji. Present on some official stickers; one emoji is 4 UTF-8 bytes. */
const STICKER_EMOJI_FIELD = 25;
const STICKER_EMOJI_TAG = (STICKER_EMOJI_FIELD << 3) | 2;
const SOUND_STICKER_EMOJI = '🔊';

/**
 * Top-level `audioStickerMessage`. Same shape as `FutureProofMessage`
 * (`message` = field 1), which is how lottie stickers and the other future-proof
 * wrappers are encoded. Baileys' generated `Message` does not know this field.
 */
const MESSAGE_AUDIO_STICKER_FIELD = 134;
const MESSAGE_AUDIO_STICKER_TAG = (MESSAGE_AUDIO_STICKER_FIELD << 3) | 2;

/** Field 1 of `FutureProofMessage`: the inner `Message`. */
const FUTURE_PROOF_MESSAGE_FIELD = 1;
const FUTURE_PROOF_MESSAGE_TAG = (FUTURE_PROOF_MESSAGE_FIELD << 3) | 2;

/** Field number of `stickerMessage` inside `Message`. */
const MESSAGE_STICKER_FIELD = 26;

const PATCHED = Symbol.for('sound-sticker-bot.encode-patched');

/** @type {Map<string, Uint8Array>} fileSha256 (base64) -> encoded AudioMessage */
const pendingAudio = new Map();

/** @param {Uint8Array} fileSha256 */
const keyOf = (fileSha256) => Buffer.from(fileSha256).toString('base64');

/**
 * Registers the audio that must travel inside the sticker identified by `fileSha256`.
 *
 * @param {Uint8Array} fileSha256 Hash of the uploaded sticker file.
 * @param {Uint8Array} audioMessageBytes Encoded `AudioMessage`.
 */
function attachAudio(fileSha256, audioMessageBytes) {
    pendingAudio.set(keyOf(fileSha256), audioMessageBytes);
}

/** @param {Uint8Array} fileSha256 */
function detachAudio(fileSha256) {
    pendingAudio.delete(keyOf(fileSha256));
}

/**
 * @param {any} message
 * @returns {Uint8Array | undefined}
 */
function pendingFor(message) {
    const sticker = message && message.stickerMessage;
    if (!sticker || !sticker.fileSha256) return undefined;
    return pendingAudio.get(keyOf(sticker.fileSha256));
}

/**
 * Copies the own fields of a protobuf object, skipping `stickerMessage`.
 * Prototype defaults stay on the prototype, so the encoder does not emit them.
 *
 * @param {any} message
 */
function withoutSticker(message) {
    const copy = Object.create(Object.getPrototypeOf(message));
    for (const key of Object.keys(message)) {
        if (key !== 'stickerMessage') copy[key] = message[key];
    }
    return copy;
}

/**
 * @param {any} proto
 * @param {any} sticker
 */
function innerStickerMessage(proto, sticker) {
    const inner = Object.create(proto.Message.prototype);
    inner.stickerMessage = sticker;
    return inner;
}

/**
 * Wraps `StickerMessage.encode` and `Message.encode`. Safe to call more than once.
 *
 * `StickerMessage.encode` appends fields 24 and 26 (and 25) for a registered
 * sticker. `Message.encode` then lifts that sticker out of field 26 and into
 * field 134, which is the envelope official clients send and consume.
 *
 * @param {any} proto The `proto` namespace exported by Baileys.
 */
function installStickerAudioPatch(proto) {
    const StickerMessage = proto.Message.StickerMessage;
    if (StickerMessage.encode[PATCHED]) return;

    const originalStickerEncode = StickerMessage.encode;
    const patchedStickerEncode = function (message, writer) {
        const result = originalStickerEncode.call(this, message, writer);
        try {
            if (message && message.fileSha256) {
                const audio = pendingAudio.get(keyOf(message.fileSha256));
                if (audio) {
                    result.uint32(STICKER_PREMIUM_TAG).uint32(0);
                    result.uint32(STICKER_EMOJI_TAG).string(SOUND_STICKER_EMOJI);
                    result.uint32(STICKER_AUDIO_TAG).bytes(audio);
                }
            }
        } catch (error) {
            log('ERR', `could not embed the audio in the sticker: ${error.message}`);
        }
        return result;
    };
    patchedStickerEncode[PATCHED] = true;
    StickerMessage.encode = patchedStickerEncode;

    const originalMessageEncode = proto.Message.encode;
    const patchedMessageEncode = function (message, writer) {
        const audio = pendingFor(message);
        if (!audio) return originalMessageEncode.call(this, message, writer);

        try {
            const result = originalMessageEncode.call(this, withoutSticker(message), writer);
            const inner = innerStickerMessage(proto, message.stickerMessage);
            result.uint32(MESSAGE_AUDIO_STICKER_TAG).fork();
            result.uint32(FUTURE_PROOF_MESSAGE_TAG).fork();
            originalMessageEncode.call(this, inner, result);
            result.ldelim().ldelim();
            return result;
        } catch (error) {
            log('ERR', `could not wrap the sound sticker: ${error.message}`);
            return originalMessageEncode.call(this, message, writer);
        }
    };
    patchedMessageEncode[PATCHED] = true;
    proto.Message.encode = patchedMessageEncode;
}

module.exports = {
    STICKER_AUDIO_FIELD,
    STICKER_AUDIO_TAG,
    STICKER_PREMIUM_FIELD,
    STICKER_PREMIUM_TAG,
    STICKER_EMOJI_FIELD,
    STICKER_EMOJI_TAG,
    SOUND_STICKER_EMOJI,
    MESSAGE_AUDIO_STICKER_FIELD,
    MESSAGE_AUDIO_STICKER_TAG,
    FUTURE_PROOF_MESSAGE_FIELD,
    FUTURE_PROOF_MESSAGE_TAG,
    MESSAGE_STICKER_FIELD,
    attachAudio,
    detachAudio,
    installStickerAudioPatch
};
