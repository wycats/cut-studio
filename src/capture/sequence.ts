import { execFile } from 'node:child_process';
import { link, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { fps } from '../core/index.ts';
import { expect } from '../expect.ts';

const run = promisify(execFile);

export interface Encoder {
  encode(sequence: string, output: string, count: number): Promise<void>;
}

export const ffmpeg: Encoder = {
  async encode(sequence, output, count) {
    await run('ffmpeg', [
      '-nostdin', '-loglevel', 'error', '-xerror', '-framerate', String(fps), '-i', sequence,
      '-frames:v', String(count), '-an', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '14',
      '-vf', 'pad=ceil(iw/2)*2:ceil(ih/2)*2', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', output,
    ], { timeout: 30 * 60 * 1000 });

    const { stdout } = await run('ffprobe', [
      '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=nb_frames,avg_frame_rate',
      '-of', 'csv=p=0', output,
    ]);
    if (stdout.trim() !== `${fps}/1,${count}`) {
      throw new Error('Incomplete CFR capture');
    }
  },
};

/**
 * Constant-frame-rate PNG sequence resampler.
 *
 * A compositor only emits changed frames. Hold each PNG up to (but not including)
 * the next presentation timestamp, quantizing the timeline once rather than per gap.
 */
export class Sequence {
  readonly directory: string;
  origin: number | undefined;
  count = 0;
  previous = -1;
  image: Buffer | undefined;
  source: string | undefined;

  constructor(directory: string) {
    this.directory = directory;
  }

  async frame(png: Buffer, timestamp: number, width: number, height: number) {
    const actualWidth = png.length >= 24 ? png.readUInt32BE(16) : 0;
    const actualHeight = png.length >= 24 ? png.readUInt32BE(20) : 0;
    if (actualWidth !== width || actualHeight !== height) {
      const scaleHint = actualWidth > 0 && actualWidth * 2 === width && actualHeight * 2 === height
        ? '; ensure Chromium is launched with --force-device-scale-factor matching deviceScaleFactor'
        : '';
      throw new Error(
        `Capture resolution differs from native viewport (got ${actualWidth}x${actualHeight}, expected ${width}x${height}${scaleHint})`,
      );
    }

    // CDP compositor wall-clock timestamps can jitter backwards slightly (e.g. NTP/display-vsync step).
    if (timestamp + 500 < this.previous) {
      throw new Error('Compositor clock moved backwards');
    }

    const monotonic = Math.max(timestamp, this.previous);
    this.origin ??= monotonic;
    this.previous = monotonic;
    await this.flush(monotonic - this.origin);
    this.image = png;
    this.source = undefined;
  }

  async flush(endMs: number) {
    const frames = Math.ceil(endMs * fps / 1000);
    while (this.count < frames) {
      const path = join(this.directory, `${this.count}.png`);
      if (this.source) {
        await link(this.source, path);
      } else {
        expect(this.image, 'Missing screencast frame');
        await writeFile(path, this.image, { flag: 'wx' });
        this.source = path;
      }

      this.count++;
    }
  }
}
