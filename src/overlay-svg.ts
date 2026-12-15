import { canvas, type TimelineFrameState } from './timeline.ts';
import type { Rect } from './schema.ts';

export const typography = `@font-face {
  font-family: Geist;
  src: url('/geist.woff2') format('woff2');
  font-weight: 100 900;
  font-display: block;
}`;

export const palettes = {
  dark: { paper: '#101114', ink: '#fafafa', chip: '#303238', accent: '#9cd6ff' },
  light: { paper: '#f1f2f4', ink: '#151619', chip: '#dfe2e7', accent: '#0059bc' },
  preview: { paper: '#1b142a', ink: '#faf5ff', chip: '#493365', accent: '#e1c2ff' },
};

function escape(text: string) {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function path({ x, y, width, height }: Rect) {
  return `M${x} ${y}h${width}v${height}h-${width}Z`;
}

function rect({ x, y, width, height }: Rect) {
  return `x="${x}" y="${y}" width="${width}" height="${height}"`;
}

function label(text: string, x: number, y: number, size: number, width: number) {
  const fit = Math.min(size, width / Array.from(text).length);

  return `<text x="${x}" y="${y}" font-size="${fit}" text-anchor="middle" dominant-baseline="central">${escape(text)}</text>`;
}

export function renderOverlay(frame: TimelineFrameState) {
  const { viewport, boundary, chapter, spotlight, ring, caption } = frame;
  const { paper, ink, chip, accent } = palettes[frame.tint];
  const page = path({ x: 0, y: 0, ...canvas });
  const gutter = Math.min(48, viewport.y);
  const size = Math.min(18, gutter * 0.58);
  const mid = gutter / 2;
  const parts = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720" width="100%" height="100%" font-family="Geist, sans-serif" font-weight="550" fill="${ink}">`,
    `<path fill="${paper}" fill-rule="evenodd" d="${page}${chapter ? '' : path(viewport)}"/>`,
  ];

  if (boundary) {
    const width = Math.min(960, size * (Array.from(boundary).length * 0.68 + 2));
    parts.push(
      `<rect x="24" y="${gutter * 0.09}" width="${width}" height="${gutter * 0.82}" rx="${mid}" fill="${chip}"/>`,
      label(boundary, 24 + width / 2, mid, size, width - size),
    );
  }

  if (chapter) {
    parts.push(`<rect x="600" y="291" width="80" height="4" fill="${accent}"/>`,
      label(chapter, 640, 360, 54, 1140));
  } else {
    if (frame.accelerated) {
      parts.push(`<g fill="${accent}">${label('4×', 1230, mid, size, 70)}</g>`);
    }

    if (caption) parts.push(label(caption, 640, 720 - mid, size * 1.1, 1190));

    parts.push(`<clipPath id="product"><rect ${rect(viewport)}/></clipPath><g clip-path="url(#product)">`);
    if (spotlight) {
      parts.push(`<path fill="black" fill-opacity=".35" fill-rule="evenodd" d="${path(viewport)}${path(spotlight)}"/>`);
    }

    if (ring) {
      parts.push(`<circle cx="${ring.x}" cy="${ring.y}" r="${9 + ring.progress * 20}" stroke="#009cff" stroke-width="3" fill="none" opacity="${1 - ring.progress}"/>`);
    }

    parts.push('</g>');
  }

  return parts.join('') + '</svg>';
}
