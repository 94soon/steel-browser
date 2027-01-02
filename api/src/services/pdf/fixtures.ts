import { createHash } from "node:crypto";

/** Builds small PDFs for the tests, so what each one contains can be read next to the test. */

interface PdfOptions {
  /** Encrypts it, with the oldest method there is. */
  password?: string;
}

/** Shift JIS without an embedded font, as older Japanese documents have it. */
export const SEIKYUSHO = { text: "請求書", shiftJis: "90BF8B818F91" };

/**
 * A page is its lines of text. `{ shiftJis }` is a line in the Japanese font. A Buffer is a page's
 * whole content, compressed already. Null is a page that the file names but doesn't have.
 */
export type PdfPage = (string | { shiftJis: string })[] | Buffer | null;

export function pdf(pages: PdfPage[], { password }: PdfOptions = {}): Buffer {
  const objects: string[] = [];
  const add = (body: string) => `${objects.push(body)} 0 R`;
  const lock = password === undefined ? undefined : lockWith(password);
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
    const plain = Buffer.isBuffer(lines) ? lines : Buffer.from(contentOf(lines), "latin1");
    const content = (lock?.encrypt(plain, objects.length + 1) ?? plain).toString("latin1");
    const filter = Buffer.isBuffer(lines) ? "/Filter /FlateDecode " : "";
    const stream = add(`<< ${filter}/Length ${content.length} >>\nstream\n${content}\nendstream`);
    return add(
      `<< /Type /Page /Parent ${tree} /MediaBox [0 0 612 792] /Contents ${stream} ` +
        `/Resources << /Font << /F1 ${latin} /F2 ${japanese} >> >> >>`,
    );
  });
  add(`<< /Type /Pages /Count ${pages.length} /Kids [${kids.join(" ")}] >>`);
  const catalog = add(`<< /Type /Catalog /Pages ${tree} >>`);
  let file = "%PDF-1.4\n";
  const offsets = objects.map((body, index) => {
    const offset = file.length;
    file += `${index + 1} 0 obj\n${body}\nendobj\n`;
    return `${String(offset).padStart(10, "0")} 00000 n \n`;
  });
  const size = objects.length + 1;
  const table = `xref\n0 ${size}\n0000000000 65535 f \n${offsets.join("")}`;
  const trailer = `trailer\n<< /Size ${size} /Root ${catalog} ${lock?.trailer ?? ""}>>`;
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

const PADDING = Buffer.from(
  "28BF4E5E4E758A4164004E56FFFA01082E2E00B6D0683E802F0CA9FE6453697A",
  "hex",
);

/** Algorithms 1 to 4 of the PDF specification, for 40-bit keys. */
function lockWith(password: string) {
  const md5 = (...parts: Buffer[]) => createHash("md5").update(Buffer.concat(parts)).digest();
  const padded = Buffer.concat([Buffer.from(password, "latin1"), PADDING]).subarray(0, 32);
  const permissions = Buffer.from([0xfc, 0xff, 0xff, 0xff]);
  const owner = rc4(md5(padded).subarray(0, 5), padded);
  const key = md5(padded, owner, permissions, Buffer.from([0])).subarray(0, 5);
  const user = rc4(key, PADDING);
  return {
    trailer:
      `/Encrypt << /Filter /Standard /V 1 /R 2 /P -4 /O <${owner.toString("hex")}> ` +
      `/U <${user.toString("hex")}> >> /ID [<00> <00>] `,
    encrypt: (data: Buffer, object: number) =>
      rc4(md5(key, Buffer.from([object, object >> 8, 0, 0, 0])).subarray(0, 10), data),
  };
}

function rc4(key: Buffer, data: Buffer): Buffer {
  const state = Array.from({ length: 256 }, (_, index) => index);
  const swap = (a: number, b: number) => {
    [state[a], state[b]] = [state[b]!, state[a]!];
  };
  for (let i = 0, j = 0; i < 256; i++) {
    j = (j + state[i]! + key[i % key.length]!) % 256;
    swap(i, j);
  }
  let i = 0;
  let j = 0;
  return data.map((byte) => {
    i = (i + 1) % 256;
    j = (j + state[i]!) % 256;
    swap(i, j);
    return byte ^ state[(state[i]! + state[j]!) % 256]!;
  }) as Buffer;
}
