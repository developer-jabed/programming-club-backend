import path from "node:path";
import PDFDocument from "pdfkit";

export interface LearnerRow {
  serial: number;
  name: string;
  phone: string;
  roll: string;
  semester: number | string;
  shift: string;
  group: string;
}

// Hind Siliguri supports both Bangla and English
const FONT_DIR = path.join(process.cwd(), "assets", "fonts");
const REGULAR = path.join(FONT_DIR, "HindSiliguri-Regular.ttf");
const BOLD = path.join(FONT_DIR, "HindSiliguri-Bold.ttf");

type Column = {
  key: keyof LearnerRow;
  title: string;
  x: number;
  w: number;
  align: "left" | "center";
};

const COLUMNS: Column[] = [
  { key: "serial", title: "SL", x: 40, w: 28, align: "center" },
  { key: "name", title: "Name", x: 72, w: 130, align: "left" },
  { key: "phone", title: "Phone", x: 208, w: 85, align: "left" },
  { key: "roll", title: "Roll", x: 300, w: 70, align: "left" },
  { key: "semester", title: "Sem", x: 378, w: 40, align: "center" },
  { key: "shift", title: "Shift", x: 426, w: 55, align: "left" },
  { key: "group", title: "Group", x: 490, w: 55, align: "center" },
];

const PAGE_TOP = 40;
const PAGE_BOTTOM = 790;
const ROW_HEIGHT = 18;
const FOOTER_Y = 810;

const segmenter = new Intl.Segmenter("bn", { granularity: "grapheme" });

export const buildLearnersPdf = (learners: LearnerRow[]): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    const doc = new PDFDocument({ margin: 40, size: "A4", bufferPages: true });
    const chunks: Buffer[] = [];
    doc.on("data", (chunk: Buffer) => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);

    try {
      doc.registerFont("regular", REGULAR);
      doc.registerFont("bold", BOLD);

      // Truncate without breaking Bangla letters apart
      const fit = (text: string, maxWidth: number) => {
        // NFKC turns "fancy" letters (𝐌𝐝) into normal ones (Md)
        const clean = text.normalize("NFKC").replace(/\s+/g, " ").trim();
        if (doc.widthOfString(clean) <= maxWidth) return clean;
        const parts = Array.from(segmenter.segment(clean), (s) => s.segment);
        while (parts.length > 1 && doc.widthOfString(parts.join("") + "…") > maxWidth) {
          parts.pop();
        }
        return parts.join("") + "…";
      };

      const drawHeader = (y: number) => {
        doc.font("bold").fontSize(9).fillColor("#000");
        for (const c of COLUMNS) {
          doc.text(c.title, c.x, y, { width: c.w, align: c.align, lineBreak: false });
        }
        doc.moveTo(40, y + 16).lineTo(555, y + 16).strokeColor("#333").lineWidth(0.8).stroke();
        doc.font("regular").fontSize(9);
        return y + 22;
      };

      doc.font("bold").fontSize(16).fillColor("#000");
      doc.text("Learners List", 40, PAGE_TOP, { align: "center", width: 515 });
      doc.font("regular").fontSize(9).fillColor("#555");
      doc.text(
        `Generated: ${new Date().toLocaleString("en-GB", { timeZone: "Asia/Dhaka" })}`,
        40,
        PAGE_TOP + 24,
        { align: "center", width: 515 }
      );

      let y = drawHeader(PAGE_TOP + 48);

      for (const learner of learners) {
        if (y + ROW_HEIGHT > PAGE_BOTTOM) {
          doc.addPage();
          y = drawHeader(PAGE_TOP);
        }
        for (const c of COLUMNS) {
          const value = fit(String(learner[c.key] ?? ""), c.w - 2);
          if (value) {
            doc.text(value, c.x, y, { width: c.w, align: c.align, lineBreak: false });
          }
        }
        y += ROW_HEIGHT;
      }

      const range = doc.bufferedPageRange();
      for (let i = range.start; i < range.start + range.count; i++) {
        doc.switchToPage(i);
        // Writing below the bottom margin would create a blank page
        const bottom = doc.page.margins.bottom;
        doc.page.margins.bottom = 0;
        doc.font("regular").fontSize(8).fillColor("#888");
        doc.text(`Page ${i + 1} of ${range.count}`, 40, FOOTER_Y, {
          align: "center",
          width: 515,
          lineBreak: false,
        });
        doc.page.margins.bottom = bottom;
      }

      doc.end();
    } catch (error) {
      reject(error);
    }
  });