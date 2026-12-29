import path from "node:path";
import PDFDocument from "pdfkit";
import { UserRole, UserStatus } from "@prisma/client";
import { prisma } from "../../shared/prisma.js";

// Hind Siliguri supports both Bangla and English
const FONT_DIR = path.join(process.cwd(), "assets", "fonts");
const REGULAR = path.join(FONT_DIR, "HindSiliguri-Regular.ttf");
const BOLD = path.join(FONT_DIR, "HindSiliguri-Bold.ttf");

type ReportRow = {
  serial: string;
  name: string;
  email: string;
  roll: string;
  problem: string;
};

type Column = {
  key: keyof ReportRow;
  title: string;
  x: number;
  w: number;
};

// A4 landscape: 842 x 595
const COLUMNS: Column[] = [
  { key: "serial", title: "SL", x: 40, w: 28 },
  { key: "name", title: "Name", x: 74, w: 220 },
  { key: "email", title: "Email", x: 300, w: 260 },
  { key: "roll", title: "Roll", x: 566, w: 110 },
  { key: "problem", title: "Problem", x: 682, w: 120 },
];

const LEFT = 40;
const RIGHT = 802;
const WIDTH = RIGHT - LEFT;
const PAGE_TOP = 40;
const PAGE_BOTTOM = 545;
const FOOTER_Y = 565;

// NFKC turns "fancy" letters (𝐌𝐝) into normal ones (Md)
const clean = (v: unknown) =>
  String(v ?? "").normalize("NFKC").replace(/\s+/g, " ").trim();

/** MEMBERS with a missing roll first, then duplicate rolls. No login check. */
const getRollProblemMembers = async (): Promise<ReportRow[]> => {
  const users = await prisma.user.findMany({
    where: {
      role: UserRole.MEMBER,
      status: { notIn: [UserStatus.INACTIVE, UserStatus.SUSPENDED] },
    },
    select: { name: true, email: true, roll: true },
    orderBy: [{ semester: "asc" }, { group: "asc" }, { name: "asc" }],
  });

  const members = users.map((u) => ({
    name: clean(u.name),
    email: clean(u.email),
    roll: clean(u.roll),
  }));

  const counts = new Map<string, number>();
  for (const m of members) {
    const key = m.roll.toLowerCase();
    if (key) counts.set(key, (counts.get(key) ?? 0) + 1);
  }

  const missing = members
    .filter((m) => !m.roll)
    .map((m) => ({ ...m, problem: "Roll not filled" }));

  const duplicates = members
    .filter((m) => (counts.get(m.roll.toLowerCase()) ?? 0) > 1)
    .sort((a, b) =>
      a.roll.toLowerCase().localeCompare(b.roll.toLowerCase(), undefined, {
        numeric: true,
      })
    )
    .map((m) => ({ ...m, problem: "Duplicate roll" }));

  return [...missing, ...duplicates].map((m, idx) => ({
    ...m,
    serial: String(idx + 1),
  }));
};

const buildRollPdf = (rows: ReportRow[]): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      margin: 40,
      size: "A4",
      layout: "landscape",
      bufferPages: true,
    });
    const chunks: Buffer[] = [];
    doc.on("data", (chunk: Buffer) => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);

    try {
      doc.registerFont("regular", REGULAR);
      doc.registerFont("bold", BOLD);

      const drawLine = (y: number, color: string, width: number) => {
        doc.moveTo(LEFT, y).lineTo(RIGHT, y).strokeColor(color).lineWidth(width).stroke();
      };

      const drawHeader = (y: number) => {
        doc.font("bold").fontSize(9).fillColor("#000");
        for (const c of COLUMNS) {
          doc.text(c.title, c.x, y, { width: c.w, lineBreak: false });
        }
        drawLine(y + 16, "#333", 0.8);
        doc.font("regular").fontSize(9);
        return y + 22;
      };

      doc.font("bold").fontSize(16).fillColor("#000");
      doc.text("Members: Missing or Duplicate Roll", LEFT, PAGE_TOP, {
        align: "center",
        width: WIDTH,
      });
      doc.font("regular").fontSize(9).fillColor("#555");
      doc.text(
        `Total: ${rows.length}  |  Generated: ${new Date().toLocaleString("en-GB", { timeZone: "Asia/Dhaka" })}`,
        LEFT,
        PAGE_TOP + 24,
        { align: "center", width: WIDTH }
      );

      let y = drawHeader(PAGE_TOP + 48);

      for (const row of rows) {
        // Rows wrap, so measure the tallest cell first
        const height = Math.max(
          ...COLUMNS.map((c) => doc.heightOfString(row[c.key], { width: c.w }))
        );

        if (y + height > PAGE_BOTTOM) {
          doc.addPage();
          y = drawHeader(PAGE_TOP);
        }

        doc.fillColor("#000");
        for (const c of COLUMNS) {
          doc.text(row[c.key], c.x, y, { width: c.w });
        }

        y += height + 4;
        drawLine(y, "#ddd", 0.5);
        y += 4;
      }

      if (rows.length === 0) {
        doc.text("No matching members.", LEFT, y);
      }

      const range = doc.bufferedPageRange();
      for (let i = range.start; i < range.start + range.count; i++) {
        doc.switchToPage(i);
        // Writing below the bottom margin would create a blank page
        const bottom = doc.page.margins.bottom;
        doc.page.margins.bottom = 0;
        doc.font("regular").fontSize(8).fillColor("#888");
        doc.text(`Page ${i + 1} of ${range.count}`, LEFT, FOOTER_Y, {
          align: "center",
          width: WIDTH,
          lineBreak: false,
        });
        doc.page.margins.bottom = bottom;
      }

      doc.end();
    } catch (error) {
      reject(error);
    }
  });

export const exportInactiveMembersPdf = async (): Promise<Buffer> =>
  buildRollPdf(await getRollProblemMembers());