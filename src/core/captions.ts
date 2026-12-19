import type { CutManifest } from './cut.ts';
import type { Takes } from './evidence.ts';
import { compose, type CaptionCue, type Composition } from './composition.ts';

function formatClock(ms: number): string {
  const t = Math.round(ms);
  const digits = (v: number, size = 2) => String(Math.floor(v)).padStart(size, '0');

  return `${digits(t / 3600000)}:${digits(t / 60000 % 60)}:${digits(t / 1000 % 60)}.${digits(t % 1000, 3)}`;
}

export function formatWebVtt(cues: readonly CaptionCue[]): string {
  const blocks = cues.map(({ startMs, endMs, text }) => {
    const escaped = text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
    return `${formatClock(startMs)} --> ${formatClock(endMs)}\n${escaped}\n\n`;
  });

  return `WEBVTT\n\n${blocks.join('')}`;
}

export function webVtt(composition: Composition): string;
export function webVtt(cut: CutManifest, takes: Takes): string;
export function webVtt(first: Composition | CutManifest, takes?: Takes): string {
  const composition = takes ? compose(first as CutManifest, takes) : (first as Composition);
  return formatWebVtt(composition.captions());
}
