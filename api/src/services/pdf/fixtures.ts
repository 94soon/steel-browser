/** Builds small PDFs for the tests, so what each one contains can be read next to the test. */

interface PdfOptions {
  /** Claims to be encrypted with a password that nobody knows. */
  locked?: boolean;
}

/** Shift JIS without an embedded font, as older Japanese documents have it. */
export const SEIKYUSHO = { text: "請求書", shiftJis: "90BF8B818F91" };

/**
 * A page is its lines of text. `{ shiftJis }` is a line in the Japanese font. A Buffer is a page's
 * whole content, compressed already. Null is a page that the file names but doesn't have.
 */
export type PdfPage = (string | { shiftJis: string })[] | Buffer | null;

export function pdf(pages: PdfPage[], { locked = false }: PdfOptions = {}): Buffer {
  const objects: string[] = [];
  const add = (body: string) => `${objects.push(body)} 0 R`;
  const latin = add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  const descendant = add(
    "<< /Type /Font /Subtype /CIDFontType0 /BaseFont /Ryumin-Light /DW 1000 " +
      "/CIDSystemInfo << /Registry (Adobe) /Ordering (Japan1) /Supplement 2 >> >>",
  );
  const japanese = add(
    "<< /Type /Font /Subtype /Type0 /BaseFont /Ryumin-Light-90ms-RKSJ-H " +
      `/Encoding /90ms-RKSJ-H /DescendantFonts [${descendant}] >>`,
  );
  const broken = add("42");
  const tree = `${objects.length + pages.filter(Boolean).length * 2 + 1} 0 R`;
  const kids = pages.map((lines) => {
    if (!lines) {
      return broken;
    }
    const content = Buffer.isBuffer(lines) ? lines.toString("latin1") : contentOf(lines);
    const filter = Buffer.isBuffer(lines) ? "/Filter /FlateDecode " : "";
    const stream = add(`<< ${filter}/Length ${content.length} >>\nstream\n${content}\nendstream`);
    return add(
      `<< /Type /Page /Parent ${tree} /MediaBox [0 0 612 792] /Contents ${stream} ` +
        `/Resources << /Font << /F1 ${latin} /F2 ${japanese} >> >> >>`,
    );
  });
  add(`<< /Type /Pages /Count ${pages.length} /Kids [${kids.join(" ")}] >>`);
  const catalog = add(`<< /Type /Catalog /Pages ${tree} >>`);
  const unknown = `<${"00".repeat(32)}>`;
  const encryption = locked
    ? `/Encrypt << /Filter /Standard /V 1 /R 2 /P -4 /O ${unknown} /U ${unknown} >> ` +
      "/ID [<00> <00>] "
    : "";

  let file = "%PDF-1.4\n";
  const offsets = objects.map((body, index) => {
    const offset = file.length;
    file += `${index + 1} 0 obj\n${body}\nendobj\n`;
    return `${String(offset).padStart(10, "0")} 00000 n \n`;
  });
  const size = objects.length + 1;
  const table = `xref\n0 ${size}\n0000000000 65535 f \n${offsets.join("")}`;
  const trailer = `trailer\n<< /Size ${size} /Root ${catalog} ${encryption}>>`;
  return Buffer.from(`${file}${table}${trailer}\nstartxref\n${file.length}\n%%EOF\n`, "latin1");
}

function contentOf(lines: (string | { shiftJis: string })[]): string {
  const shown = lines.map((line) =>
    typeof line === "string"
      ? `/F1 12 Tf (${line.replace(/[\\()]/g, "\\$&")}) Tj T*`
      : `/F2 12 Tf <${line.shiftJis}> Tj T*`,
  );
  return `BT 14 TL 72 720 Td\n${shown.join("\n")}\nET`;
}
