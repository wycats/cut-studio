import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { BoundFrame, EvidenceEvent } from '../src/core/index.ts';
import { FrameKind, IpcClient, type EvidenceMessage } from '../src/capture/ipc-client.ts';

function readEnvelopes(chunks: Buffer[]): Array<{ kind: number; payload: Buffer }> {
  let buf = Buffer.concat(chunks);
  const frames: Array<{ kind: number; payload: Buffer }> = [];
  while (buf.length >= 5) {
    const len = buf.readUInt32BE(0);
    if (buf.length < 4 + len) break;
    const kind = buf.readUInt8(4);
    const payload = buf.subarray(5, 4 + len);
    frames.push({ kind, payload });
    buf = buf.subarray(4 + len);
  }
  expect(buf.length).toBe(0);
  return frames;
}

describe('IpcClient.sendEvidence batching', () => {
  it('splits large evidence payloads into bounded IPC frames preserving order', async () => {
    const baseTmp = process.platform !== 'win32' && tmpdir().length > 60 ? '/tmp' : tmpdir();
    const dir = mkdtempSync(join(baseTmp, 'cs-ipc-'));
    const sockPath = process.platform === 'win32'
      ? `\\\\.\\pipe\\cs-ipc-test-${process.pid}-${Date.now()}`
      : join(dir, 't.sock');
    const received: Buffer[] = [];

    let resolveDone!: () => void;
    let rejectDone!: (err: unknown) => void;
    const doneReading = new Promise<void>((resolve, reject) => {
      resolveDone = resolve;
      rejectDone = reject;
    });

    const server = createServer(socket => {
      socket.on('data', chunk => {
        received.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      });
      socket.on('end', () => {
        server.close(err => (err ? rejectDone(err) : resolveDone()));
      });
      socket.on('error', rejectDone);
    });
    server.on('error', rejectDone);
    await new Promise<void>(resolve => server.listen(sockPath, resolve));

    const events: EvidenceEvent[] = Array.from({ length: 12 }, (_, idx) => ({
      kind: 'marker',
      at: idx * 100,
      name: `mark-${idx}`,
    }));
    const bounds: BoundFrame[] = Array.from({ length: 15 }, (_, idx) => ({
      tMs: idx * 33,
      boxes: {
        hero: { x: 0.1, y: 0.1, width: 0.5, height: 0.5 },
        panel: { x: 0.6, y: 0.2, width: 0.3, height: 0.4 },
      },
    }));

    try {
      const client = await IpcClient.connect(sockPath);
      await client.sendEvidence(
        {
          events,
          bounds,
          metadata: { tag: 'batched' },
        },
        256,
      );
      client.close();
      await doneReading;

      const frames = readEnvelopes(received);
      expect(frames.length).toBeGreaterThan(4);

      const reassembledEvents: EvidenceEvent[] = [];
      const reassembledBounds: BoundFrame[] = [];
      let mergedMetadata: Record<string, unknown> = {};

      for (const frame of frames) {
        expect(frame.kind).toBe(FrameKind.Evidence);
        expect(frame.payload.length).toBeLessThanOrEqual(256);
        const parsed = JSON.parse(frame.payload.toString('utf8')) as EvidenceMessage;
        if (parsed.events) reassembledEvents.push(...parsed.events);
        if (parsed.bounds) reassembledBounds.push(...parsed.bounds);
        if (parsed.metadata) mergedMetadata = { ...mergedMetadata, ...parsed.metadata };
      }

      expect(reassembledEvents).toEqual(events);
      expect(reassembledBounds).toEqual(bounds);
      expect(mergedMetadata).toEqual({ tag: 'batched' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
