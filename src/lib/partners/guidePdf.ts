import { PDFDocument, PDFName, PDFString, StandardFonts, rgb } from "pdf-lib";

import type { PDFFont, PDFPage } from "pdf-lib";
import type { Guide } from "./guide";

const WIDTH = 612;
const HEIGHT = 792;
const MARGIN = 44;
const INNER = WIDTH - MARGIN * 2;
const INK = rgb(0.1, 0.1, 0.13);

/** #rrggbb as pdf-lib's color */
const color = (hex: string) => {
  const value = Number.parseInt(hex.slice(1), 16);
  return rgb(
    ((value >> 16) & 255) / 255,
    ((value >> 8) & 255) / 255,
    (value & 255) / 255,
  );
};

/** Text the built-in fonts can draw: accents they lack are dropped */
const drawable = (font: PDFFont, value: string) =>
  [...value.replace(/\s+/g, " ")]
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

/** Break text to a width, splitting a word (a long link) only when it must */
const wrap = (font: PDFFont, size: number, width: number, value: string) => {
  const rows: string[] = [];
  let row = "";
  for (let word of drawable(font, value).split(" ")) {
    const next = row ? `${row} ${word}` : word;
    if (font.widthOfTextAtSize(next, size) <= width) {
      row = next;
      continue;
    }
    if (row) rows.push(row);
    while (font.widthOfTextAtSize(word, size) > width) {
      let cut = word.length - 1;
      while (
        cut > 1 &&
        font.widthOfTextAtSize(word.slice(0, cut), size) > width
      )
        cut--;
      rows.push(word.slice(0, cut));
      word = word.slice(cut);
    }
    row = word;
  }
  if (row) rows.push(row);
  return rows;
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
  doc.setTitle(guide.title);
  const regular = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const accent = color(brand.accent);
  const body = 9.8 * scale;
  const leading = body * 1.36;

  let page = doc.addPage([WIDTH, HEIGHT]);
  let y = HEIGHT - MARGIN;

  const need = (height: number) => {
    if (y - height >= MARGIN) return;
    page = doc.addPage([WIDTH, HEIGHT]);
    y = HEIGHT - MARGIN;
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
    for (const row of wrap(font, size, width, value)) {
      need(size * 1.36);
      y -= size * 1.36;
      page.drawText(row, { x, y, size, font, color: fill });
      if (url)
        linkArea(doc, page, url, [
          x,
          y - 2,
          x + font.widthOfTextAtSize(row, size),
          y + size,
        ]);
    }
  };

  // Header
  let titleX = MARGIN;
  if (brand.logo)
    try {
      const image = await doc.embedPng(brand.logo);
      const fit = image.scaleToFit(60, 34);
      page.drawImage(image, { x: MARGIN, y: y - fit.height, ...fit });
      titleX += fit.width + 12;
    } catch {
      // A logo that cannot be read leaves the name alone
    }
  write(guide.title, {
    font: bold,
    size: 21,
    x: titleX,
    width: WIDTH - MARGIN - titleX,
  });
  y -= 12;
  write(guide.intro, { size: body * 1.1 });
  y -= 12;

  // Their link, on a tinted panel
  if (guide.link) {
    const note = wrap(regular, body, INNER - 28, guide.linkNote);
    const shown = guide.link.replace("https://", "");
    const size = Math.min(
      15,
      (15 * (INNER - 28)) / bold.widthOfTextAtSize(drawable(bold, shown), 15),
    );
    const height = 48 + note.length * leading;
    need(height);
    page.drawRectangle({
      x: MARGIN,
      y: y - height,
      width: INNER,
      height,
      color: accent,
      opacity: 0.07,
    });
    page.drawRectangle({
      x: MARGIN,
      y: y - height,
      width: 4,
      height,
      color: accent,
    });
    const bottom = y - height;
    const inset = { x: MARGIN + 16, width: INNER - 28 };
    y -= 5;
    write("Your Link", { ...inset, font: bold, size: 11.5, fill: accent });
    write(shown, { ...inset, font: bold, size, fill: accent, url: guide.link });
    write(guide.linkNote, inset);
    y = bottom - 4;
  }

  for (const section of guide.sections) {
    y -= 9 * scale;
    need(40);
    write(section.title, { font: bold, size: 12 * scale, fill: accent });
    y -= 1;
    if (section.intro) write(section.intro);
    for (const { label, url } of section.links ?? []) {
      need(leading);
      const top = y;
      write(label, { font: bold, width: 104 });
      const after = y;
      y = top;
      write(url.replace("https://", ""), {
        x: MARGIN + 112,
        width: INNER - 112,
        fill: accent,
        url,
      });
      y = Math.min(y, after);
    }
    for (const line of section.lines ?? []) {
      need(leading);
      page.drawCircle({
        x: MARGIN + 4,
        y: y - leading + body * 0.32,
        size: 1.4,
        color: INK,
      });
      write(line, { x: MARGIN + 13, width: INNER - 13 });
    }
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
  for (const scale of [1.06, 1, 0.94, 0.88]) {
    const doc = await draw(guide, brand, scale);
    if (doc.getPageCount() === 1) return doc.save();
  }

  return (await draw(guide, brand, 1)).save();
};
