import { randomBytes } from "node:crypto";
import { open, readFile, type FileHandle } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { CDPSession, Page, Protocol } from "puppeteer-core";

const PDFJS = dirname(createRequire(import.meta.url).resolve("pdfjs-dist/package.json"));

const TEMPLATE = fileURLToPath(new URL("../../templates/pdf-viewer.html", import.meta.url));

const ASSET = /^(build\/pdf(\.worker)?\.min\.mjs|(cmaps|standard_fonts|wasm|iccs)\/[\w-][\w.-]*)$/;

const BYTES = /^bytes\/(\d+)-(\d+)$/;

const MAX_CHUNK = 16 * 1024 * 1024;

const TYPES: Record<string, string> = {
  ".mjs": "text/javascript",
  ".wasm": "application/wasm",
};

const OPEN_MS = 10_000;

const PICTURE_SIDE = 1_500;

const LOCKED = `new Promise((resolve) => {
  const look = () => globalThis.pdfViewer
    ? resolve(pdfViewer.ready.then(() => pdfViewer.locked))
    : setTimeout(look, 20);
  look();
})`;

export interface ViewedPdf {
  /** Where the browser got the file. */
  url: string;
  path: string;
  name: string;
  password?: string;
  /** Where a viewer showed it before, if the browser had no address that a site can answer. */
  address?: string;
}

export interface ViewerEvents {
  /** The tab goes to the viewer's address now. The user can leave it again at any time. */
  loading(viewer: PdfViewer): void;
  unlocked(password: string): void;
  closed(): void;
}

/** Without data, the PDF has no such page. */
export interface PagePicture {
  pages: number;
  data?: string;
}

/**
 * Shows a downloaded PDF in a tab, at the address it came from. Chrome's own viewer would show it
 * only if Chrome didn't save it, and its pages can't be read. The site gets
 * no request: this answers all of them, from the saved file and from pdf.js.
 */
export class PdfViewer {
  /** Whether only this viewer can answer the address. */
  readonly invented: boolean;
  readonly address: string;
  private readonly base: string;
  private readonly binding = `unlocked_${randomBytes(8).toString("hex")}`;
  private closed = false;
  private readonly arrived = Promise.withResolvers<void>();
  private showing = true;
  /** The page load that got the viewer. */
  private loaderId?: string;

  private constructor(
    private readonly page: Page,
    private readonly session: CDPSession,
    private readonly file: FileHandle,
    private readonly size: number,
    private readonly pdf: ViewedPdf,
    private readonly events: ViewerEvents,
  ) {
    this.invented = !/^https?:/.test(pdf.url);
    this.base =
      this.invented && pdf.address
        ? new URL("/", pdf.address).href
        : `https://pdf-${randomBytes(8).toString("hex")}.invalid/`;
    this.address = this.invented
      ? pdf.address ?? `${this.base}${encodeURIComponent(pdf.name)}`
      : pdf.url.replace(/#.*/s, "");
  }

  /** Resolves when the first page or the question for a password can be drawn. */
  static async open(
    page: Page,
    pdf: ViewedPdf,
    events: ViewerEvents,
    go?: () => Promise<unknown>,
  ): Promise<PdfViewer> {
    const file = await open(pdf.path);
    let viewer: PdfViewer | undefined;
    try {
      const { size } = await file.stat();
      const session = await page.createCDPSession();
      viewer = new PdfViewer(page, session, file, size, pdf, events);
      await viewer.show(go);
      return viewer;
    } catch (error) {
      await (viewer ? viewer.close() : file.close());
      throw error;
    }
  }

  /** Whether it needs a password that the user has not typed yet. */
  locked(): Promise<boolean> {
    return this.evaluate(LOCKED);
  }

  picture(page: number, maxLength: number): Promise<PagePicture> {
    return this.evaluate(`pdfViewer.picture(${page}, ${PICTURE_SIDE}, ${maxLength})`);
  }

  async close() {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.arrived.resolve();
    this.page.off("close", this.onClosed);
    this.events.closed();
    await Promise.allSettled([this.session.detach(), this.file.close()]);
  }

  /** Another page took its place, maybe at the same address. */
  private readonly onNavigated = ({ frame }: Protocol.Page.FrameNavigatedEvent) => {
    if (!frame.parentId && this.loaderId && frame.loaderId !== this.loaderId) {
      void this.close();
    }
  };

  private readonly onClosed = () => void this.close();

  private async show(go?: () => Promise<unknown>) {
    const { session, page } = this;
    session.on("Fetch.requestPaused", (event) => {
      // A request that ended, such as one of a closed tab, can't be answered any more.
      void this.answer(event).catch(() => undefined);
    });
    session.on("Runtime.bindingCalled", ({ name, payload }) => {
      if (name === this.binding) {
        this.pdf.password = payload;
        this.events.unlocked(payload);
      }
    });
    await Promise.all([
      session.send("Page.enable"),
      session.send("Runtime.enable"),
      session.send("Runtime.addBinding", { name: this.binding }),
      session.send("Network.enable"),
      // The site's service worker would otherwise answer before this does.
      session.send("Network.setBypassServiceWorker", { bypass: true }),
      session.send("Fetch.enable", {
        patterns: [
          { urlPattern: this.address.replace(/[*?\\]/g, "\\$&"), resourceType: "Document" },
          { urlPattern: `${this.base}*` },
        ],
      }),
    ]);
    page.on("close", this.onClosed);
    session.on("Page.frameNavigated", this.onNavigated);
    this.events.loading(this);
    await (go?.() ?? page.goto(this.address, { waitUntil: "domcontentloaded", timeout: OPEN_MS }));
    this.showing = false;
    this.arrived.resolve();
    if (!this.loaderId) {
      // The tab got there without loading the address, such as within the site's own page.
      await this.close();
      return;
    }
    await Promise.all([
      session.send("Network.setBypassServiceWorker", { bypass: false }),
      this.locked(),
    ]).catch((error) => {
      if (!this.closed) {
        throw error;
      }
    });
  }

  private async answer({ requestId, request, networkId }: Protocol.Fetch.RequestPausedEvent) {
    const reply = (type: string, body: Buffer, headers: Record<string, string> = {}) =>
      this.session.send("Fetch.fulfillRequest", {
        requestId,
        responseCode: 200,
        responseHeaders: Object.entries({
          "content-type": type,
          "access-control-allow-origin": "*",
          "cache-control": "no-store",
          ...headers,
        }).map(([name, value]) => ({ name, value })),
        body: body.toString("base64"),
      });
    if (request.url.replace(/#.*/s, "") === this.address) {
      // The site may have something newer for anyone who loads its address again.
      if (!this.showing && !this.invented) {
        return this.session.send("Fetch.continueRequest", { requestId });
      }
      this.loaderId = networkId;
      return reply("text/html; charset=utf-8", await this.html(), {
        "content-security-policy": this.policy(),
        "referrer-policy": "no-referrer",
      });
    }
    const path = request.url.slice(this.base.length);
    if (path === "password") {
      // The page asks for it, so that no page of a site is ever given it.
      return reply("application/json", Buffer.from(JSON.stringify(this.pdf.password ?? null)));
    }
    const [, begin, end] = BYTES.exec(path)?.map(Number) ?? [];
    if (begin !== undefined && end! > begin && end! - begin <= MAX_CHUNK) {
      const buffer = Buffer.alloc(end! - begin);
      await this.file.read(buffer, 0, buffer.length, begin);
      return reply("application/octet-stream", buffer);
    }
    const asset = ASSET.test(path) ? await readFile(join(PDFJS, path)).catch(() => null) : null;
    return asset
      ? reply(TYPES[extname(path)] ?? "application/octet-stream", asset)
      : this.session.send("Fetch.failRequest", { requestId, errorReason: "AddressUnreachable" });
  }

  private async html(): Promise<Buffer> {
    const literal = (value: unknown) => JSON.stringify(value).replaceAll("<", "\\u003c");
    const settings = {
      base: this.base,
      size: this.size,
      name: this.pdf.name,
      binding: this.binding,
    };
    const template = await readFile(TEMPLATE, "utf8");
    return Buffer.from(template.replace("/* SETTINGS */ null", () => literal(settings)));
  }

  /** The PDF comes from any website, so its page has no origin and reaches nothing but this. */
  private policy(): string {
    return [
      "sandbox allow-scripts allow-forms",
      "form-action 'none'",
      "default-src 'none'",
      `script-src 'unsafe-inline' 'wasm-unsafe-eval' ${this.base}`,
      `connect-src ${this.base}`,
      "style-src 'unsafe-inline'",
      "img-src blob: data:",
      `font-src blob: data: ${this.base}`,
    ].join("; ");
  }

  private async evaluate<T>(expression: string): Promise<T> {
    await this.arrived.promise;
    const { result, exceptionDetails } = await this.session.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (exceptionDetails) {
      throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    }
    return result.value as T;
  }
}
