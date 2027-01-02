import type { CDPSession, Protocol } from "puppeteer-core";
import { markPersonFields } from "../commands/secrets.js";
import type { Tab } from "../commands/tabs.js";
import {
  CHANGED_FIELDS,
  COVER,
  FOCUS,
  FOCUSED_ELEMENT,
  REMEMBER_FIELDS,
  UNCOVER,
  VALUES_OF_THESE,
} from "./page-scripts.js";
import type { PersonValues } from "./person-values.js";

const GROUP = "steel-person";

export interface Document {
  session: CDPSession;
  frameId: string;
  contextId: number;
}

/** All documents of a tab, those of other sites in frames included. */
export async function documentsOf(tab: Tab): Promise<Document[]> {
  await tab.session();
  const found: Document[] = [];
  for (const session of tab.sessions()) {
    const visit = async ({ frame, childFrames = [] }: Protocol.Page.FrameTree) => {
      const contextId = await tab.world(session, frame.id, frame.loaderId);
      found.push({ session, frameId: frame.id, contextId });
      for (const child of childFrames) await visit(child);
    };
    const { frameTree } = await session.send("Page.getFrameTree");
    await visit(frameTree);
  }
  return found;
}

export async function callIn<T>(
  { session, contextId }: Document,
  functionDeclaration: string,
  args: unknown[] = [],
): Promise<T> {
  const { result, exceptionDetails } = await session.send("Runtime.callFunctionOn", {
    executionContextId: contextId,
    functionDeclaration,
    arguments: args.map((value) => ({ value })),
    returnByValue: true,
  });
  if (exceptionDetails) throw new Error("A script did not run in the page");
  return result.value as T;
}

export async function rememberFields(tab: Tab): Promise<void> {
  for (const document of await documentsOf(tab)) await callIn(document, REMEMBER_FIELDS);
}

/** Notes which fields the person changed, and what is in them, so that the AI never sees it. */
export async function noteChangedFields(tab: Tab, values: PersonValues): Promise<void> {
  for (const { session, contextId } of await documentsOf(tab)) {
    try {
      const { result } = await session.send("Runtime.callFunctionOn", {
        executionContextId: contextId,
        functionDeclaration: CHANGED_FIELDS,
        objectGroup: GROUP,
      });
      if (!result.objectId) continue;
      const objectId = result.objectId;
      const typed = await session.send("Runtime.callFunctionOn", {
        objectId,
        functionDeclaration: VALUES_OF_THESE,
        returnByValue: true,
      });
      for (const value of typed.result.value as string[]) values.add(value);
      const { result: fields } = await session.send("Runtime.getProperties", {
        objectId,
        ownProperties: true,
      });
      const ids = await Promise.all(
        fields
          .filter(({ name, value }) => /^\d+$/.test(name) && value?.objectId)
          .map(async ({ value }) => {
            const { node } = await session.send("DOM.describeNode", {
              objectId: value!.objectId!,
            });
            return node.backendNodeId;
          }),
      );
      markPersonFields(session, ids);
    } finally {
      await session.send("Runtime.releaseObjectGroup", { objectGroup: GROUP }).catch(() => {});
    }
  }
}

/** Takes a picture on which nothing shows that the AI may not see. Throws if that isn't sure. */
export async function withCover<T>(
  tab: Tab,
  values: PersonValues,
  capture: () => Promise<T>,
): Promise<T> {
  const documents = await documentsOf(tab);
  const search = values.forSearch();
  try {
    await Promise.all(documents.map((document) => callIn(document, COVER, [search])));
    return await capture();
  } finally {
    await Promise.all(documents.map((document) => callIn(document, UNCOVER).catch(() => {})));
  }
}

export interface Focus {
  /** Of the page or the frame that gets the keys. */
  origin: string;
  /** Of the page around it. */
  pageOrigin: string;
  editable: boolean;
  password: boolean;
  session: CDPSession;
}

/** Where keys go now, also inside a frame of another site. */
export async function focusOf(tab: Tab): Promise<Focus> {
  const documents = await documentsOf(tab);
  let document = documents[0]!;
  const visited = new Set<Document>();
  for (;;) {
    visited.add(document);
    const focus = await callIn<{
      frame: boolean;
      editable: boolean;
      password: boolean;
      origin: string;
    }>(document, FOCUS);
    const { frame, ...rest } = focus;
    const inner = frame ? await focusedFrame(document, documents) : undefined;
    if (inner && !visited.has(inner)) {
      document = inner;
      continue;
    }
    const page = await callIn<{ origin: string }>(documents[0]!, FOCUS);
    return { ...rest, pageOrigin: page.origin, session: document.session };
  }
}

async function focusedFrame(
  { session, contextId }: Document,
  documents: Document[],
): Promise<Document | undefined> {
  const { result } = await session.send("Runtime.callFunctionOn", {
    executionContextId: contextId,
    functionDeclaration: FOCUSED_ELEMENT,
    objectGroup: GROUP,
  });
  if (!result.objectId) return undefined;
  const { node } = await session
    .send("DOM.describeNode", { objectId: result.objectId })
    .finally(() => session.send("Runtime.releaseObject", { objectId: result.objectId! }));
  const frameId = node.contentDocument?.frameId ?? node.frameId;
  const found = documents.find((document) => document.frameId === frameId);
  // Without this, a key meant for one site could be shown as meant for another.
  if (!found) throw new Error("Can't tell which site has the focus");
  return found;
}
