import type { Rect } from './evidence.ts';
import type { ChapterItem, TimelineFrameState } from './composition.ts';
import { canvas } from './constants.ts';

/**
 * Shared SVG overlay renderer and hit-test layout.
 *
 * Stage-parts DOM contract (relied on by Studio UI and browser tests):
 * - `[data-field="boundary"]` — editable boundary badge (when permitted by policy)
 * - `[data-field="caption"]` — editable bottom caption
 * - `[data-field="chapter"]` — editable active opening-card title
 * - `[data-field="subtitle"]` — editable active opening-card subtitle
 * - `[data-state="current" | "done" | "upcoming"]` — chapter outline row groups
 * - `[data-clip-index="<n>"]` — clickable outline jump targets for non-current chapters
 */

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
  const fit = Math.min(size, width / Math.max(1, Array.from(text).length));

  return { text, x, y, size: fit, width, anchor: 'middle', weight: 550 };
}

type Label = ReturnType<typeof label> & { tracking?: string };

export const subtitleLeading = 1.32;

function textElement({ text, x, y, size, anchor, weight, tracking }: Label, continuation = '') {
  const spacing = tracking ? ` letter-spacing="${tracking}"` : '';
  const second = continuation
    ? `<tspan x="${x}" dy="${subtitleLeading}em">${escape(continuation)}</tspan>`
    : '';

  return `<text x="${x}" y="${y}" font-size="${size}" font-weight="${weight}"${spacing} text-anchor="${anchor}" dominant-baseline="central">${escape(text)}${second}</text>`;
}

// Budget advances in em so Node and the browser lay out the same lines without a DOM measurement.
function lineWidth(text: string) {
  function advance(char: string) {
    if (/[ il.,:!|']/.test(char)) return 0.32;
    if (/[mwMW]/.test(char)) return 1.1;
    if (/[a-z]/.test(char)) return 0.65;
    if (/[A-Z0-9]/.test(char)) return 0.82;

    return 1.1;
  }

  let width = 0;
  for (const char of text) width += advance(char);

  return Math.max(1, width);
}

function subtitleLines(text: string, width: number) {
  if (lineWidth(text) * 24 <= width) return { first: text, second: '' };

  const middle = Math.floor(text.length / 2);
  const before = text.lastIndexOf(' ', middle);
  const after = text.indexOf(' ', middle);
  const split = after < 0 || (before >= 0 && middle - before < after - middle) ? before : after;

  if (split >= 0) return { first: text.slice(0, split + 1), second: text.slice(split + 1) };

  const graphemes = new Intl.Segmenter().segment(text);
  const index = graphemes.containing(middle)?.index || text.length;

  return { first: text.slice(0, index), second: text.slice(index) };
}

function openingLayout({ chapter, chapterSubtitle, toc }: TimelineFrameState) {
  const centerX = canvas.width / 2;
  const centerY = canvas.height / 2;
  const width = toc ? 920 : 1080;
  const { first, second } = subtitleLines(chapterSubtitle ?? '', width);
  const extra = second ? 80 : first ? 48 : 0;
  const pitch = 88;
  const height = (toc?.length ?? 0) * pitch + extra;
  const scale = toc ? Math.min(1, 560 / height) : 1;
  const tracking = '-0.025em';
  const rows = toc?.map(({ clipIndex, title, state }, index) => {
    const current = state === 'current';
    const text = current ? chapter ?? title : title;
    const offset = (index + 0.5) * pitch - height / 2 + (state === 'upcoming' ? extra : 0);
    const titleLabel = {
      text,
      x: 232,
      y: centerY + 8 + offset * scale,
      size: Math.min((current ? 46 : 38) * scale, width / lineWidth(text)),
      width,
      anchor: 'start',
      weight: current ? 630 : 450,
      tracking,
    };

    return { clipIndex, state, title: titleLabel };
  });

  const title = rows?.find(row => row.state === 'current')?.title ?? {
    ...label(chapter ?? '', centerX, centerY, 54, 1140),
    tracking,
  };
  const subtitle = {
    text: first,
    x: title.x,
    y: title.y + (toc ? 49 * scale : 60),
    size: Math.min(24 * scale, width / Math.max(lineWidth(first), lineWidth(second))),
    width,
    anchor: title.anchor,
    weight: 430,
  };

  const highlight = {
    x: 128,
    y: title.y - 36 * scale,
    width: 1056,
    height: (72 + extra) * scale,
  };

  return { chapter: title, subtitle, second, rows, scale, highlight };
}

export function overlayLayout(frame: TimelineFrameState) {
  const gutter = Math.min(48, frame.viewport.y);
  const size = Math.min(18, gutter * 0.58);
  const mid = gutter / 2;
  const boundary = frame.boundary ?? '';
  const width = Math.min(960, size * (Array.from(boundary).length * 0.68 + 2));

  return {
    gutter, size, width,
    boundary: label(boundary, 24 + width / 2, mid, size, width - size),
    ...openingLayout(frame),
    caption: label(frame.caption ?? '', canvas.width / 2, canvas.height - mid + frame.captionOffsetY, size * 1.1, 1190),
  };
}

const markerRadius = { done: 17, current: 21, upcoming: 19 };

function marker(state: ChapterItem['state'], index: number, tint: TimelineFrameState['tint']) {
  const { accent, paper, ink } = palettes[tint];
  const radius = markerRadius[state];
  if (state === 'done') {
    return `<circle r="${radius}" fill="${accent}" opacity=".82"/>` +
      `<path d="M-7 0l5 5L7 -5" fill="none" stroke="${paper}" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/>`;
  }

  const badge = state === 'current'
    ? `<circle r="26" fill="${accent}" opacity=".08"/>` +
      `<circle r="${radius}" fill="${accent}" fill-opacity=".13" stroke="${accent}" stroke-width="1.5"/>`
    : `<circle r="${radius}" fill="none" stroke="${ink}" stroke-opacity=".22"/>`;
  const color = state === 'current' ? `fill="${accent}"` : 'opacity=".58"';
  const number = String(index + 1).padStart(2, '0');

  return badge + `<text ${color} text-anchor="middle" dominant-baseline="central" font-size="17" font-weight="600" style="font-variant-numeric:tabular-nums">${number}</text>`;
}

function openingCard(frame: TimelineFrameState, labels: ReturnType<typeof overlayLayout>) {
  const { accent, ink } = palettes[frame.tint];
  const { rows, scale, chapter, subtitle, second, highlight } = labels;
  const opacity = frame.chapterOpacity;
  const detail = frame.chapterSubtitle
    ? `<g data-field="subtitle" fill-opacity=".74" opacity="${opacity}">${textElement(subtitle, second)}</g>`
    : '';

  if (!rows) {
    const ruleWidth = 80;
    return `<g data-field="chapter" opacity="${opacity}">` +
      `<rect x="${canvas.width / 2 - ruleWidth / 2}" y="291" width="${ruleWidth}" height="4" rx="2" fill="${accent}"/>` +
      `${textElement(chapter)}</g>${detail}`;
  }

  const parts: string[] = [];
  for (const [index, { clipIndex, state, title }] of rows.entries()) {
    const next = rows[index + 1];
    if (next) {
      const start = title.y + markerRadius[state] * scale;
      const end = next.title.y - markerRadius[next.state] * scale;
      parts.push(`<path d="M182 ${start}V${end}" stroke="${ink}" stroke-opacity=".14" opacity="${opacity}"/>`);
    }

    const current = state === 'current';
    const style = current ? 'data-field="chapter"' : `fill-opacity="${state === 'done' ? 0.48 : 0.68}"`;
    if (current) {
      parts.push(
        `<g data-state="current">`,
        `<rect ${rect(highlight)} rx="14" fill-opacity=".04" stroke="${ink}" stroke-opacity=".1" opacity="${opacity}"/>`,
      );
    } else {
      parts.push(
        `<g data-state="${state}" data-clip-index="${clipIndex}">`,
        `<rect x="${highlight.x}" y="${title.y - 28 * scale}" width="${highlight.width}" height="${56 * scale}" fill="transparent"/>`,
      );
    }

    parts.push(
      `<g transform="translate(182 ${title.y}) scale(${scale})" opacity="${opacity}">${marker(state, index, frame.tint)}</g>`,
      `<g ${style} opacity="${opacity}">${textElement(title)}</g>`,
      current ? detail : '',
      '</g>',
    );
  }

  return parts.join('');
}

export function renderOverlay(frame: TimelineFrameState, labels = overlayLayout(frame), washId = 'opening-wash') {
  const { viewport, boundary, chapter, spotlight, ring, caption } = frame;
  const { paper, ink, chip, accent } = palettes[frame.tint];
  const page = path({ x: 0, y: 0, ...canvas });
  const { gutter, size, width } = labels;
  const mid = gutter / 2;
  const parts = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${canvas.width} ${canvas.height}" width="100%" height="100%" font-family="Geist, sans-serif" font-weight="550" fill="${ink}">`,
    `<path fill="${paper}" fill-rule="evenodd" d="${page}${chapter ? '' : path(viewport, 10)}"/>`,
  ];

  if (chapter) {
    const { highlight, rows } = labels;
    const center = highlight.y + highlight.height / 2;
    const strength = frame.tint === 'light' ? '.05' : '.07';
    parts.push(
      `<defs><radialGradient id="${washId}">`,
      `<stop stop-color="${accent}" stop-opacity="${strength}"/>`,
      `<stop offset="1" stop-color="${accent}" stop-opacity="0"/>`,
      '</radialGradient></defs>',
      `<ellipse cx="${rows ? 476 : canvas.width / 2}" cy="${center}" rx="720" ry="340" fill="url(#${washId})" opacity="${frame.chapterOpacity}"/>`,
    );
  }

  if (boundary) {
    parts.push(
      '<g data-field="boundary">',
      `<rect x="24" y="${gutter * 0.09}" width="${width}" height="${gutter * 0.82}" rx="${mid}" fill="${chip}"/>`,
      textElement(labels.boundary),
      '</g>',
    );
  }

  if (chapter) {
    parts.push(openingCard(frame, labels));
  } else {
    if (frame.rate > 1) {
      parts.push(`<g fill="${accent}">${textElement(label(`${frame.rate}×`, canvas.width - 50, mid, size, 70))}</g>`);
    }

    if (caption) {
      parts.push(
        `<g data-field="caption" opacity="${frame.captionOpacity}">`,
        textElement(labels.caption),
        '</g>',
      );
    }

    parts.push(`<clipPath id="product"><rect ${rect(viewport)} rx="10"/></clipPath><g clip-path="url(#product)">`);
    const spotlightRegions = frame.spotlightRects?.length
      ? frame.spotlightRects
      : spotlight
        ? [spotlight]
        : [];
    if (spotlightRegions.length) {
      const margin = 6;
      const minX = viewport.x + margin;
      const minY = viewport.y + margin;
      const maxX = viewport.x + viewport.width - margin;
      const maxY = viewport.y + viewport.height - margin;
      const padX = spotlightRegions.length > 1 ? 3 : 4;
      const padY = spotlightRegions.length > 1 ? 1 : 4;
      const radius = spotlightRegions.length > 1 ? 4 : 8;
      const focuses = spotlightRegions.map(region => {
        const left = Math.max(minX, region.x - padX);
        const top = Math.max(minY, region.y - padY);
        const right = Math.min(maxX, region.x + region.width + padX);
        const bottom = Math.min(maxY, region.y + region.height + padY);
        return {
          x: left,
          y: top,
          width: Math.max(0, right - left),
          height: Math.max(0, bottom - top),
        };
      }).filter(f => f.width > 0 && f.height > 0);
      const holes = focuses.map(f => path(f, radius)).join('');
      const outlines = focuses
        .map(f => `<rect ${rect(f)} rx="${radius}" fill="none" stroke="${accent}" stroke-width="1.5" stroke-opacity=".75"/>`)
        .join('');
      parts.push(
        `<g opacity="${frame.spotlightOpacity}">`,
        `<path fill="black" fill-opacity=".35" fill-rule="evenodd" d="${path(viewport)}${holes}"/>`,
        outlines,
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
