import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { sha256 } from "@ipa/domain";
import type { Worker } from "tesseract.js";

export interface ParsedDoc {
  sha256: string;
  method: "text_layer" | "ocr" | "ocr_rendered_pdf";
  pages: number;
  text: string;
  /** Mean OCR word confidence in [0,1]; null for text-layer PDFs. */
  ocrConfidence: number | null;
  ms: number;
}

/** A PDF page with fewer characters than this in its text layer is treated as scanned and OCR'd. */
const MIN_TEXT_CHARS_PER_PAGE = 40;
/** Invoices are short; a longer PDF goes to a person instead of being rendered and OCR'd page by page. */
export const DEFAULT_MAX_PDF_PAGES = 20;

export class PageLimitError extends Error {}

export class Parser {
  // One shared OCR worker, created once even when many documents are parsed concurrently.
  private worker: Promise<Worker> | null = null;

  constructor(private readonly opts: { cacheDir: string; tessdataDir: string; offline?: boolean; maxPages?: number }) {}

  /** Parse a document, cache-first by content hash. With `offline`, a cache miss is an error (CI). */
  async parse(file: string, mime: string, knownSha256?: string): Promise<ParsedDoc> {
    // With a known hash (from the manifest) the cache is consulted without reading the file, so CI replays
    // without the licensed documents being present.
    if (knownSha256) {
      const hit = path.join(this.opts.cacheDir, `${knownSha256}.json`);
      if (existsSync(hit)) return JSON.parse(readFileSync(hit, "utf8")) as ParsedDoc;
    }
    const bytes = readFileSync(file);
    const hash = sha256(bytes);
    const cached = path.join(this.opts.cacheDir, `${hash}.json`);
    if (existsSync(cached)) return JSON.parse(readFileSync(cached, "utf8")) as ParsedDoc;
    if (this.opts.offline) throw new Error(`parse cache miss for ${file} (${hash}); run the live path once`);
    const t0 = Date.now();
    let doc: Omit<ParsedDoc, "ms" | "sha256">;
    if (mime === "application/pdf") {
      const layer = await pdfTextLayer(bytes, this.opts.maxPages ?? DEFAULT_MAX_PDF_PAGES);
      if (layer.text.replace(/\s/g, "").length >= MIN_TEXT_CHARS_PER_PAGE * layer.pages) {
        doc = { method: "text_layer", pages: layer.pages, text: layer.text, ocrConfidence: null };
      } else {
        doc = await this.ocrPdf(file, layer.pages);
      }
    } else {
      const r = await this.ocr(bytes);
      doc = { method: "ocr", pages: 1, text: r.text, ocrConfidence: r.confidence };
    }
    const out: ParsedDoc = { ...doc, sha256: hash, ms: Date.now() - t0 };
    mkdirSync(this.opts.cacheDir, { recursive: true });
    writeFileSync(`${cached}.tmp`, JSON.stringify(out));
    renameSync(`${cached}.tmp`, cached);
    return out;
  }

  async close(): Promise<void> {
    const w = this.worker;
    this.worker = null;
    if (w) await (await w).terminate();
  }

  private async ocr(image: Buffer): Promise<{ text: string; confidence: number }> {
    this.worker ??= (async () => {
      const { createWorker } = await import("tesseract.js");
      mkdirSync(this.opts.tessdataDir, { recursive: true });
      // cachePath keeps eng.traineddata on disk after the first download.
      const w = await createWorker("eng", 1, { cachePath: this.opts.tessdataDir });
      // PSM 6 = assume a uniform block of text; keeps table rows on one line far better than the default.
      await w.setParameters({ tessedit_pageseg_mode: "6" as never, preserve_interword_spaces: "1" });
      return w;
    })();
    const r = await (await this.worker).recognize(image);
    return { text: r.data.text, confidence: (r.data.confidence ?? 0) / 100 };
  }

  /** Scanned PDF: render pages with poppler's pdftoppm (if installed) and OCR each page. */
  private async ocrPdf(file: string, pages: number): Promise<Omit<ParsedDoc, "ms" | "sha256">> {
    const dir = mkdtempSync(path.join(os.tmpdir(), "ipa-pdf-"));
    try {
      try {
        // Async with a timeout: a large scan must not block the API's event loop or hang the request.
        // -l: never render past the page limit (the page count was already checked, this bounds a lying header too).
        await execFileAsync("pdftoppm", ["-r", "200", "-l", String(this.opts.maxPages ?? DEFAULT_MAX_PDF_PAGES), "-png", file, path.join(dir, "p")], { timeout: 60_000 });
      } catch (e) {
        const err = e as NodeJS.ErrnoException & { killed?: boolean };
        throw new Error(err.code === "ENOENT" ? "scanned PDF needs pdftoppm (poppler) for OCR" : err.killed ? "pdftoppm timed out after 60 s" : `pdftoppm failed: ${err.message.slice(0, 200)}`, { cause: e });
      }
      const texts: string[] = [];
      const confs: number[] = [];
      for (const f of readdirSync(dir).filter((x) => x.endsWith(".png")).sort()) {
        const r = await this.ocr(readFileSync(path.join(dir, f)));
        texts.push(r.text);
        confs.push(r.confidence);
      }
      return { method: "ocr_rendered_pdf", pages, text: texts.join("\n\f\n"), ocrConfidence: confs.length ? confs.reduce((a, b) => a + b, 0) / confs.length : 0 };
    } finally {
      rmSync(dir, { recursive: true, force: true }); // rendered pages can be large
    }
  }
}

/** Text layer with lines rebuilt from glyph positions (pdf.js gives positioned runs, not lines). */
export async function pdfTextLayer(bytes: Buffer, maxPages = Infinity): Promise<{ text: string; pages: number }> {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const fonts = path.join(path.dirname(new URL(import.meta.resolve("pdfjs-dist/package.json")).pathname), "standard_fonts") + "/";
  const task = pdfjs.getDocument({ data: new Uint8Array(bytes), useSystemFonts: false, standardFontDataUrl: fonts, verbosity: 0 });
  const doc = await task.promise;
  if (doc.numPages > maxPages) {
    await task.destroy();
    throw new PageLimitError(`PDF has ${doc.numPages} pages; the intake limit is ${maxPages}`);
  }
  const pageTexts: string[] = [];
  for (let p = 1; p <= doc.numPages; p++) {
    const page = await doc.getPage(p);
    const content = await page.getTextContent();
    const runs = (content.items as { str: string; transform: number[]; width: number }[]).filter((i) => typeof i.str === "string" && i.str.trim() !== "");
    const rows: { y: number; runs: { x: number; w: number; s: string }[] }[] = [];
    for (const r of runs) {
      const x = r.transform[4]!;
      const y = r.transform[5]!;
      const row = rows.find((q) => Math.abs(q.y - y) < 2.5);
      if (row) row.runs.push({ x, w: r.width, s: r.str });
      else rows.push({ y, runs: [{ x, w: r.width, s: r.str }] });
    }
    rows.sort((a, b) => b.y - a.y);
    const lines = rows.map((row) => {
      row.runs.sort((a, b) => a.x - b.x);
      let line = "";
      let end = 0;
      for (const r of row.runs) {
        // Wide horizontal gaps become runs of spaces so table columns stay visually separated.
        const gap = line ? Math.max(1, Math.round((r.x - end) / 4)) : 0;
        line += " ".repeat(Math.min(gap, 12)) + r.s;
        end = r.x + r.w;
      }
      return line;
    });
    pageTexts.push(lines.join("\n"));
  }
  const pages = doc.numPages;
  await task.destroy();
  return { text: pageTexts.join("\n\f\n"), pages };
}
