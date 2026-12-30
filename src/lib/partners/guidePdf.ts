import { PDFDocument, PDFName, PDFString, StandardFonts, rgb } from "pdf-lib";

import { splitLinks } from "./guide";

import type { PDFFont, PDFPage } from "pdf-lib";
import type { Guide, GuideSection } from "./guide";

const WIDTH = 612;
const HEIGHT = 792;
const MARGIN = 44;
const INNER = WIDTH - MARGIN * 2;
const INK = rgb(0.1, 0.1, 0.13);
const MUTED = rgb(0.36, 0.36, 0.41);
/** Room kept at the foot of each page for its stamp */
const FOOT = 42;

/** #rrggbb as pdf-lib's color */
const color = (hex: string) => {
  const value = Number.parseInt(hex.slice(1), 16);
  return rgb(
    ((value >> 16) & 255) / 255,
    ((value >> 8) & 255) / 255,
    (value & 255) / 255,
  );
};

/** White or ink, whichever reads better on a color */
const readableOn = (hex: string) => {
  const [r = 0, g = 0, b = 0] = [1, 3, 5]
    .map((at) => Number.parseInt(hex.slice(at, at + 2), 16) / 255)
    .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.3 ? INK : rgb(1, 1, 1);
};

/** Text the built-in fonts can draw: accents they lack are dropped */
const drawable = (font: PDFFont, value: string) =>
  [...value.replace(/[ \t\r\n]+/g, " ")]
    .map((char) => {
      for (const option of [
        char,
        char.normalize("NFKD").replace(/[\u0300-\u036f]/g, ""),
      ])
        try {
          font.encodeText(option);
          return option;
        } catch {}
      return "?";
    })
    .join("");

/**
 * How wide text really draws. The library's own measure subtracts kerning
 * that the page never applies, so it comes out short
 */
const widthOf = (font: PDFFont, value: string, size: number) => {
  let width = 0;
  for (const char of value) width += font.widthOfTextAtSize(char, size);
  return width;
};

/** Break text to a width, splitting a word (a long link) only when it must */
const wrap = (font: PDFFont, size: number, width: number, value: string) => {
  const rows: string[] = [];
  let row = "";
  for (let word of drawable(font, value).split(" ")) {
    const next = row ? `${row} ${word}` : word;
    if (widthOf(font, next, size) <= width) {
      row = next;
      continue;
    }
    if (row) rows.push(row);
    while (widthOf(font, word, size) > width) {
      let cut = word.length - 1;
      while (cut > 1 && widthOf(font, word.slice(0, cut), size) > width) cut--;
      rows.push(word.slice(0, cut));
      word = word.slice(cut);
    }
    row = word;
  }
  if (row) rows.push(row);
  return rows;
};

/** Wrap text whose first row starts after something already on that row */
const wrapAfter = (
  font: PDFFont,
  size: number,
  width: number,
  taken: number,
  value: string,
) => {
  const words = drawable(font, value).split(" ");
  let first = "";
  while (words.length) {
    const next = first ? `${first} ${words[0]}` : `${words[0]}`;
    if (widthOf(font, next, size) > width - taken) break;
    first = next;
    words.shift();
  }
  return [first, ...wrap(font, size, width, words.join(" "))];
};

/** Make a drawn area open a link */
const linkArea = (
  doc: PDFDocument,
  page: PDFPage,
  url: string,
  rect: [number, number, number, number],
) =>
  page.node.addAnnot(
    doc.context.register(
      doc.context.obj({
        Type: "Annot",
        Subtype: "Link",
        Rect: rect,
        Border: [0, 0, 0],
        A: { Type: "Action", S: PDFName.of("URI"), URI: PDFString.of(url) },
      }),
    ),
  );

/** Draw the guide at one text scale; returns the pages it took */
const draw = async (
  guide: Guide,
  brand: { accent: string; logo: string | null },
  scale: number,
) => {
  const doc = await PDFDocument.create();
  doc.setTitle(`${guide.title}, ${guide.stamp}`);
  const regular = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const accent = color(brand.accent);
  // Its own object, so text on the panel is told apart from ink elsewhere
  const onAccent = { ...readableOn(brand.accent) };
  const body = 9.8 * scale;
  const leading = body * 1.36;

  let page = doc.addPage([WIDTH, HEIGHT]);
  let y = HEIGHT - MARGIN;

  const need = (height: number) => {
    if (y - height >= FOOT) return;
    page = doc.addPage([WIDTH, HEIGHT]);
    y = HEIGHT - MARGIN;
  };

  /** Keep a link's words on one row, so it stays a link */
  const keepLinks = (value: string) =>
    guide.inline.reduce(
      (kept, { text }) => kept.replaceAll(text, text.replaceAll(" ", "\u00a0")),
      value,
    );

  /** One row of text, with any address in it drawn as a link */
  const drawRow = (
    row: string,
    x: number,
    size: number,
    font: PDFFont,
    fill: ReturnType<typeof rgb>,
    url?: string,
  ) => {
    const piece = (value: string, at: number, link?: string) => {
      const width = widthOf(font, value, size);
      const shade = link && fill !== onAccent ? accent : fill;
      page.drawText(value, { x: at, y, size, font, color: shade });
      if (link) {
        page.drawLine({
          start: { x: at, y: y - size * 0.14 },
          end: { x: at + width, y: y - size * 0.14 },
          thickness: size * 0.05,
          color: shade,
        });
        linkArea(doc, page, link, [at, y - 2, at + width, y + size]);
      }
      return at + width;
    };
    if (url) {
      piece(row, x, url);
      return;
    }
    let at = x;
    for (const part of splitLinks(row.replaceAll("\u00a0", " "), guide.inline))
      at = piece(part.text, at, part.url);
  };

  const write = (
    value: string,
    {
      font = regular,
      size = body,
      x = MARGIN,
      width = INNER,
      fill = INK,
      url,
    }: {
      font?: PDFFont;
      size?: number;
      x?: number;
      width?: number;
      fill?: ReturnType<typeof rgb>;
      url?: string;
    } = {},
  ) => {
    for (const row of wrap(font, size, width, keepLinks(value))) {
      need(size * 1.36);
      y -= size * 1.36;
      drawRow(row, x, size, font, fill, url);
    }
  };

  // Header: the logo centered on the title and the line under it
  const headerTop = y;
  let titleX = MARGIN;
  if (brand.logo)
    try {
      const image = await doc.embedPng(brand.logo);
      const scaled = image.scaleToFit(64, 38);
      page.drawImage(image, {
        x: MARGIN,
        y: headerTop - 18.5 - scaled.height / 2,
        ...scaled,
      });
      titleX += scaled.width + 14;
    } catch {
      // A logo that cannot be read leaves the name alone
    }
  const titleRoom = WIDTH - MARGIN - titleX;
  page.drawText(drawable(bold, guide.title), {
    x: titleX,
    y: headerTop - 17,
    size: Math.min(
      21,
      (21 * titleRoom) / widthOf(bold, drawable(bold, guide.title), 21),
    ),
    font: bold,
    color: INK,
  });
  const madeFor = drawable(regular, guide.madeFor);
  page.drawText(madeFor, {
    x: titleX,
    y: headerTop - 33,
    size: Math.min(
      9.5,
      (9.5 * titleRoom) / Math.max(1, widthOf(regular, madeFor, 9.5)),
    ),
    font: regular,
    color: MUTED,
  });
  y = headerTop - 52;

  // Their code and link, the part they come back for
  const pad = 18;
  const wide = INNER - pad * 2;
  const headline = guide.code ?? guide.link?.replace("https://", "") ?? null;
  const note = wrap(regular, body, wide, keepLinks(guide.linkNote));
  const fit = (value: string, size: number, width: number) =>
    Math.min(size, (size * width) / widthOf(bold, drawable(bold, value), size));
  const showLink = Boolean(guide.code && guide.link);
  const noteTop = showLink ? 116 : 94;
  const height = headline ? noteTop + note.length * leading + 4 : 64;
  need(height);
  const top = y;
  page.drawRectangle({
    x: MARGIN,
    y: top - height,
    width: INNER,
    height,
    color: accent,
  });
  const left = MARGIN + pad;
  const put = (
    value: string,
    x: number,
    down: number,
    size: number,
    font: PDFFont,
    url?: string | null,
  ) => {
    const shown = drawable(font, value);
    page.drawText(shown, { x, y: top - down, size, font, color: onAccent });
    if (url) {
      page.drawLine({
        start: { x, y: top - down - size * 0.17 },
        end: { x: x + widthOf(font, shown, size), y: top - down - size * 0.17 },
        thickness: size * 0.05,
        color: onAccent,
      });
      linkArea(doc, page, url, [
        x,
        top - down - 3,
        x + widthOf(font, shown, size),
        top - down + size,
      ]);
    }
  };
  if (headline) {
    const stat = 104;
    const room = wide - guide.highlights.length * stat - 8;
    put(guide.code ? "Your Code" : "Your Link", left, 27, 11, bold);
    put(
      headline,
      left,
      70,
      fit(headline, 44, room),
      bold,
      guide.code ? null : guide.link,
    );
    guide.highlights.forEach(({ value, label }, index) => {
      const x =
        WIDTH - MARGIN - pad - (guide.highlights.length - index) * stat + 10;
      put(value, x, 56, fit(value, 21, stat - 10), bold);
      put(label, x, 70, 9.5, regular);
    });
    if (showLink && guide.link) {
      const shown = guide.link.replace("https://", "");
      put(shown, left, 95, fit(shown, 14, wide), bold, guide.link);
    }
    note.forEach((row, index) => {
      y = top - noteTop - index * leading;
      drawRow(row, left, body, regular, onAccent);
    });
  } else {
    put("Your code is being set up", left, 30, 15, bold);
    put("Download this guide again once it's ready.", left, 47, body, regular);
  }
  y = top - height - 4;
  // The panel and How You Earn already say it for a code
  if (!guide.code) write(guide.intro);

  // Getting started, in order
  y -= 9 * scale;
  need(40);
  write("Getting Started", { font: bold, size: 12 * scale, fill: accent });
  y -= 3;
  const box = 14 * scale;
  guide.steps.forEach((step, index) => {
    const x = MARGIN + box + 9;
    const width = INNER - box - 9;
    const text = `${step.title}. ${step.text}`;
    need(wrap(regular, body, width, text).length * leading + 4);
    const boxY = y - leading + body * 0.35 - box / 2;
    page.drawRectangle({
      x: MARGIN,
      y: boxY,
      width: box,
      height: box,
      color: accent,
    });
    const label = String(index + 1);
    page.drawText(label, {
      x: MARGIN + (box - widthOf(bold, label, 9 * scale)) / 2,
      y: boxY + box * 0.28,
      size: 9 * scale,
      font: bold,
      color: onAccent,
    });
    const title = `${step.title}.`;
    const titleWidth = widthOf(bold, title, body) + body * 0.4;
    const [first = "", ...rest] = wrapAfter(
      regular,
      body,
      width,
      titleWidth,
      keepLinks(step.text),
    );
    y -= leading;
    page.drawText(title, { x, y, size: body, font: bold, color: INK });
    drawRow(first, x + titleWidth, body, regular, INK);
    for (const row of rest) {
      y -= leading;
      drawRow(row, x, body, regular, INK);
    }
    y -= 3.5 * scale;
  });

  const drawSection = (section: GuideSection, x: number, width: number) => {
    write(section.title, {
      font: bold,
      size: 12 * scale,
      fill: accent,
      x,
      width,
    });
    y -= 1;
    if (section.intro) {
      write(section.intro, { x, width });
      y -= 2.5 * scale;
    }
    for (const { label, url } of section.links ?? []) {
      need(leading);
      const rowTop = y;
      write(label, { font: bold, x, width: 104 });
      const after = y;
      y = rowTop;
      write(url.replace("https://", ""), {
        x: x + 112,
        width: width - 112,
        fill: accent,
        url,
      });
      y = Math.min(y, after);
    }
    if (section.links?.length && section.lines?.length) y -= 3 * scale;
    for (const line of section.lines ?? []) {
      need(leading);
      page.drawCircle({
        x: x + 4,
        y: y - leading + body * 0.32,
        size: 1.4,
        color: INK,
      });
      write(line, { x: x + 13, width: width - 13 });
    }
  };

  const gutter = 24;
  const halfWidth = (INNER - gutter) / 2;
  const halfHeight = (section: GuideSection) =>
    12 * scale * 1.36 +
    1 +
    (section.lines ?? []).reduce(
      (sum, line) =>
        sum +
        wrap(regular, body, halfWidth - 13, keepLinks(line)).length * leading,
      0,
    );

  for (let i = 0; i < guide.sections.length; i++) {
    const section = guide.sections[i];
    const beside = guide.sections[i + 1];
    if (!section) continue;
    // A long guide closes up between sections before it takes a second page
    y -= (scale < 0.9 ? 6 : 11) * scale;
    if (section.half && beside?.half) {
      // Kept whole, so the pair never splits across pages
      need(Math.max(halfHeight(section), halfHeight(beside)));
      const pairTop = y;
      drawSection(section, MARGIN, halfWidth);
      const after = y;
      y = pairTop;
      drawSection(beside, MARGIN + halfWidth + gutter, halfWidth);
      y = Math.min(y, after);
      i++;
      continue;
    }
    need(40);
    drawSection(section, MARGIN, INNER);
  }

  y -= 8;
  need(34);
  page.drawLine({
    start: { x: MARGIN, y },
    end: { x: WIDTH - MARGIN, y },
    thickness: 0.6,
    color: rgb(0.75, 0.75, 0.75),
  });
  y -= 2;
  write(guide.footer, { size: 8.2 });

  // Loose pages of a longer guide say whose copy and which version they are
  const pages = doc.getPages();
  if (pages.length > 1)
    pages.forEach((each, index) => {
      const at = { y: 26, size: 8.2, font: regular, color: MUTED };
      each.drawText(drawable(regular, guide.stamp), { x: MARGIN, ...at });
      const count = `Page ${index + 1} of ${pages.length}`;
      each.drawText(count, {
        x: WIDTH - MARGIN - widthOf(regular, count, 8.2),
        ...at,
      });
    });

  return doc;
};

/**
 * The guide as a letter-size PDF. Text shrinks a little when that keeps it
 * on one page; a guide with many lines of its own runs onto a second
 */
export const guidePdf = async (
  guide: Guide,
  brand: { accent: string; logo: string | null },
): Promise<Uint8Array> => {
  for (const scale of [1.12, 1.06, 1, 0.94, 0.88, 0.84]) {
    const doc = await draw(guide, brand, scale);
    if (doc.getPageCount() === 1) return doc.save();
  }

  return (await draw(guide, brand, 1)).save();
};
