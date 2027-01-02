import { open } from "node:fs/promises";
import { setTimeout } from "node:timers/promises";
import { PdfViewer } from "../pdf/viewer.js";
import type { Download } from "./downloads.js";
import type { Tab, TabRegistry } from "./tabs.js";

const HEADER_BYTES = 1024;

const ANSWER_MS = 300;

const POLL_MS = 10;

interface View {
  tab: Tab;
  download: Download;
  viewer: PdfViewer;
}

/** The tabs that show a PDF. Chrome only saves PDFs, so each one gets a viewer once it is saved. */
export class PdfTabs {
  private readonly views = new Map<Tab, View>();
  private readonly decisions = new WeakMap<Download, Promise<boolean>>();

  constructor(private readonly tabs: TabRegistry) {}

  /**
   * Whether the download takes the place of a page, as it would in any browser: the site didn't
   * ask to save it, and no script or `download` link did.
   */
  shows(download: Download): Promise<boolean> {
    const known = this.decisions.get(download);
    if (known) {
      return known;
    }
    const decision = this.decide(download);
    this.decisions.set(download, decision);
    return decision;
  }

  /** Chrome may report the download before the answer that led to it. */
  private async decide(download: Download): Promise<boolean> {
    for (const until = Date.now() + ANSWER_MS; Date.now() < until; await setTimeout(POLL_MS)) {
      if (this.tabs.hasVanished(download.frameId)) {
        return true;
      }
      const answer = this.tabs.byTargetId(download.frameId)?.answer;
      if (answer?.url === download.url) {
        return answer.pdf && !answer.attachment;
      }
    }
    return false;
  }

  /** Shows a download that was just saved, unless its tab went on to another page meanwhile. */
  async show(download: Download) {
    if (!(await this.shows(download)) || !(await isPdf(download.path!))) {
      return;
    }
    const tab = this.tabs.byTargetId(download.frameId);
    if (!tab || tab.committedAt <= download.startedAt) {
      await this.open(download, tab);
    }
  }

  of(tab: Tab): Download | undefined {
    return this.views.get(tab)?.download;
  }

  find(download: Download): View | undefined {
    return [...this.views.values()].find((view) => view.download === download);
  }

  /** Opens a tab for it if none is given. */
  async open(download: Download, tab?: Tab): Promise<View> {
    const place = tab ?? (await this.tabs.create());
    await this.close(place);
    try {
      const viewer = await PdfViewer.open(
        await place.navigable(),
        {
          url: download.url,
          path: download.path!,
          name: download.file,
          password: download.password,
        },
        {
          unlocked: (password) => {
            download.password = password;
          },
          closed: () => {
            if (this.views.get(place)?.download === download) {
              this.views.delete(place);
            }
          },
        },
      );
      const view = { tab: place, download, viewer };
      this.views.set(place, view);
      return view;
    } catch (error) {
      if (!tab) {
        await this.tabs.close(place).catch(() => undefined);
      }
      throw error;
    }
  }

  async close(tab: Tab) {
    await this.views.get(tab)?.viewer.close();
  }

  closeAll() {
    for (const { viewer } of [...this.views.values()]) {
      void viewer.close();
    }
  }
}

async function isPdf(path: string): Promise<boolean> {
  const file = await open(path);
  try {
    const { buffer, bytesRead } = await file.read(Buffer.alloc(HEADER_BYTES), 0, HEADER_BYTES, 0);
    return buffer.subarray(0, bytesRead).includes("%PDF-");
  } finally {
    await file.close();
  }
}
