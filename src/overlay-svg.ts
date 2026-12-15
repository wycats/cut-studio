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

function path({ x, y, width, height }: Rect, radius = 0) {
  if (!radius) return `M${x} ${y}h${width}v${height}h-${width}Z`;

  const r = Math.min(radius, width / 2, height / 2);
  const w = width - 2 * r;
  const h = height - 2 * r;
  const arc = `a${r} ${r} 0 0 1`;

  return `M${x + r} ${y}h${w}${arc} ${r} ${r}v${h}${arc} ${-r} ${r}` +
    `h${-w}${arc} ${-r} ${-r}v${-h}${arc} ${r} ${-r}Z`;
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
    `<path fill="${paper}" fill-rule="evenodd" d="${page}${chapter ? '' : path(viewport, 10)}"/>`,
  ];

  if (boundary) {
    const width = Math.min(960, size * (Array.from(boundary).length * 0.68 + 2));
    parts.push(
      `<rect x="24" y="${gutter * 0.09}" width="${width}" height="${gutter * 0.82}" rx="${mid}" fill="${chip}"/>`,
      label(boundary, 24 + width / 2, mid, size, width - size),
    );
  }

  if (chapter) {
    parts.push(
      `<g opacity="${frame.chapterOpacity}">`,
      `<rect x="600" y="291" width="80" height="4" fill="${accent}"/>`,
      label(chapter, 640, 360, 54, 1140),
      '</g>',
    );
  } else {
    if (frame.accelerated) {
      parts.push(`<g fill="${accent}">${label('4×', 1230, mid, size, 70)}</g>`);
    }

    if (caption) {
      parts.push(
        `<g opacity="${frame.captionOpacity}" transform="translate(0 ${frame.captionOffsetY})">`,
        label(caption, 640, 720 - mid, size * 1.1, 1190),
        '</g>',
      );
    }

    parts.push(`<clipPath id="product"><rect ${rect(viewport)} rx="10"/></clipPath><g clip-path="url(#product)">`);
    if (spotlight) {
      const margin = 6;
      const minX = viewport.x + margin;
      const minY = viewport.y + margin;
      const maxX = viewport.x + viewport.width - margin;
      const maxY = viewport.y + viewport.height - margin;
      const left = Math.max(minX, spotlight.x - 4);
      const top = Math.max(minY, spotlight.y - 4);
      const right = Math.min(maxX, spotlight.x + spotlight.width + 4);
      const bottom = Math.min(maxY, spotlight.y + spotlight.height + 4);
      const focus = {
        x: left,
        y: top,
        width: Math.max(0, right - left),
        height: Math.max(0, bottom - top),
      };
      parts.push(
        `<g opacity="${frame.spotlightOpacity}">`,
        `<path fill="black" fill-opacity=".35" fill-rule="evenodd" d="${path(viewport)}${path(focus, 8)}"/>`,
        `<rect ${rect(focus)} rx="8" fill="none" stroke="${accent}" stroke-width="1.5" stroke-opacity=".75"/>`,
        '</g>',
      );
    }

    if (ring) {
      const center = `cx="${ring.x}" cy="${ring.y}"`;
      parts.push(
        `<circle ${center} r="${ring.radius}" stroke="${accent}" stroke-width="2" fill="none" opacity="${ring.opacity}"/>`,
        `<circle ${center} r="4" fill="${accent}" opacity="${ring.dotOpacity}"/>`,
      );
    }

    parts.push(
      '</g>',
      `<rect ${rect(viewport)} rx="10" fill="none" stroke="${ink}" stroke-width="1" stroke-opacity=".18"/>`,
    );
  }

  return parts.join('') + '</svg>';
}
