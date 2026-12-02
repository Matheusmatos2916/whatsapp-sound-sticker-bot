'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { probeVideo, inspectAudio } = require('../src/media/probe');
const { encodeWebp } = require('../src/media/sticker');
const { extractAudio } = require('../src/media/audio');
const { parseWebp } = require('../src/media/webp');

async function main() {
    const input = process.argv[2];
    if (!input) {
        console.error('Usage: node scripts/benchmark.js <video> [output.json]');
        process.exitCode = 1;
        return;
    }
    const inputPath = path.resolve(input);
    if (!fs.existsSync(inputPath)) throw new Error(`input not found: ${inputPath}`);

    const outputPath = path.resolve(process.argv[3] || 'benchmark-results.json');
    const info = await probeVideo(inputPath);
    if (!info.duration) throw new Error('could not determine video duration');

    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'sticker-benchmark-'));
    const results = {
        input: inputPath,
        source: { duration: info.duration, fps: info.sourceFps, video: info.video, audio: info.audio },
        encodings: [],
        audioOffsets: []
    };

    try {
        for (const fps of [15, 20, 24]) {
            for (const quality of [75, 60, 50]) {
                const webp = path.join(work, `fps${fps}-q${quality}.webp`);
                const started = performance.now();
                const bytes = await encodeWebp(inputPath, webp, { fps, quality, duration: info.duration });
                const elapsedMs = Math.round(performance.now() - started);
                const animation = parseWebp(fs.readFileSync(webp));
                results.encodings.push({
                    fpsRequested: fps,
                    fpsEffective: animation && animation.frames > 0
                        ? Number((animation.frames / animation.duration).toFixed(3))
                        : null,
                    quality,
                    frames: animation ? animation.frames : null,
                    durationSeconds: animation ? animation.duration : null,
                    bytes,
                    elapsedMs
                });
            }
        }

        for (const leadMs of [0, 50, 100, 150, 200]) {
            const ogg = path.join(work, `lead${leadMs}.ogg`);
            await extractAudio(inputPath, ogg, info.duration, { mode: 'wav48', kbps: 32, leadMs });
            const audio = await inspectAudio(ogg);
            results.audioOffsets.push({
                leadMs,
                durationSeconds: audio.duration,
                startTimeSeconds: audio.startTime,
                bytes: fs.statSync(ogg).size
            });
        }
    } finally {
        fs.rmSync(work, { recursive: true, force: true });
    }

    fs.writeFileSync(outputPath, `${JSON.stringify(results, null, 2)}\n`);
    console.log(JSON.stringify(results, null, 2));
    console.log(`Saved: ${outputPath}`);
}

main().catch((error) => {
    console.error(error.stack || error.message);
    process.exitCode = 1;
});
