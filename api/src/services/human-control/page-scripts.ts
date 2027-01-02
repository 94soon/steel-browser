/** Kept in the isolated world of the Commands API, which pages can't see. */
const STATE = `(globalThis.__steelPerson ??= { touched: new WeakSet(), before: new WeakMap() })`;

const FIELDS = `(() => {
  const chosen = ["checkbox", "radio", "range", "color", "file", "button", "submit", "reset", "image", "hidden"];
  const found = [];
  const visit = (root) => {
    for (const element of root.querySelectorAll("*")) {
      if (element instanceof HTMLInputElement) {
        if (!chosen.includes(element.type)) found.push(element);
      } else if (
        element instanceof HTMLTextAreaElement ||
        (element.hasAttribute("contenteditable") && element.isContentEditable)
      ) {
        found.push(element);
      }
      if (element.shadowRoot) visit(element.shadowRoot);
    }
  };
  visit(document);
  return found;
})()`;

const VALUE_OF = `(field) => ("value" in field ? field.value : field.innerText || "")`;

/** Notes what the fields hold before the person starts. Asked again, it keeps the first answer. */
export const REMEMBER_FIELDS = `function () {
  const state = ${STATE};
  const valueOf = ${VALUE_OF};
  for (const field of ${FIELDS}) {
    if (!state.before.has(field)) state.before.set(field, valueOf(field));
  }
}`;

/** The fields that hold something else than before, also when a keypad on the page filled them. */
export const CHANGED_FIELDS = `function () {
  const state = ${STATE};
  const valueOf = ${VALUE_OF};
  const known = state.before;
  state.before = new WeakMap();
  return ${FIELDS}.filter((field) => {
    const before = known.get(field) ?? ("value" in field ? field.defaultValue : valueOf(field));
    const value = valueOf(field);
    if (!value.trim() || value === before) return false;
    state.touched.add(field);
    return true;
  });
}`;

export const VALUES_OF_THESE = `function () {
  return this.map(${VALUE_OF});
}`;

/** A square picture that the page itself calls a QR code. */
export const IS_QR_CODE = `(element) => {
    const drawn = ["IMG", "CANVAS", "svg"].includes(element.tagName);
    if (!drawn && !/qr/i.test(element.id + " " + element.getAttribute("class"))) return false;
    if (!drawn && !getComputedStyle(element).backgroundImage.includes("url(")) return false;
    const { width, height } = element.getBoundingClientRect();
    if (width < 60 || width > 800 || height < 0.8 * width || height > 1.25 * width) return false;
    const names = (node) =>
      ["id", "class", "alt", "title", "aria-label", "data-testid", "src"]
        .map((name) => node?.getAttribute?.(name) ?? "")
        .filter((name) => !name.startsWith("data:"))
        .join(" ");
    const around = [element, element.parentElement, element.parentElement?.parentElement];
    return around.some((node) => /(^|[^a-z])qr([^a-z]|$)|qr[-_ ]?(code|img|image|login)|qrcode/i.test(names(node)));
}`;

const HIDDEN_TEXT = [
  "color",
  "-webkit-text-fill-color",
  "-webkit-text-stroke-color",
  "caret-color",
  "text-shadow",
];

/**
 * Before a picture for the AI: makes the fields that the person filled, other places that show the
 * same values, and sign-in QR codes invisible. Nothing on the page moves.
 */
export const COVER = `function (values) {
  const state = ${STATE};
  state.covered ??= new Map();
  const cover = (element, properties) => {
    if (!element?.style || state.covered.has(element)) return;
    state.covered.set(element, element.getAttribute("style"));
    element.style.setProperty("transition", "none", "important");
    for (const [name, value] of properties) element.style.setProperty(name, value, "important");
  };
  const hideText = ${JSON.stringify(
    HIDDEN_TEXT.map((name) => [name, name === "text-shadow" ? "none" : "transparent"]),
  )};
  const gap = /[\\s-]/;
  const visit = (root) => {
    let text = "";
    const at = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    while (values.length > 0 && walker.nextNode()) {
      const node = walker.currentNode;
      if (["SCRIPT", "STYLE", "NOSCRIPT"].includes(node.parentElement?.tagName)) continue;
      for (const letter of node.data) {
        if (gap.test(letter)) continue;
        const lower = letter.toLowerCase();
        text += lower;
        for (let index = 0; index < lower.length; index++) at.push(node);
      }
    }
    for (const value of values) {
      for (let start = text.indexOf(value); start >= 0; start = text.indexOf(value, start + 1)) {
        for (const node of new Set(at.slice(start, start + value.length))) {
          cover(node.parentElement, hideText);
        }
      }
    }
    for (const element of root.querySelectorAll("*")) {
      if (state.touched.has(element)) {
        cover(element, hideText);
        for (const inner of element.querySelectorAll("*")) cover(inner, hideText);
      } else if (values.length > 0 && "value" in element && typeof element.value === "string") {
        const value = element.value.replace(/[\\s-]+/g, "").toLowerCase();
        if (values.some((known) => value.includes(known))) cover(element, hideText);
      }
      if ((${IS_QR_CODE})(element)) cover(element, [["visibility", "hidden"]]);
      if (element.shadowRoot) visit(element.shadowRoot);
    }
  };
  visit(document);
}`;

export const UNCOVER = `function () {
  for (const [element, style] of ${STATE}.covered ?? []) {
    // Chrome writes changed styles to the attribute only when it is read. Without this, removing
    // it would leave an empty one.
    element.getAttribute("style");
    if (style === null) element.removeAttribute("style");
    else element.setAttribute("style", style);
  }
  ${STATE}.covered?.clear();
}`;

/** Where a key would go: the field, or the frame that has the focus. */
export const FOCUS = `function () {
  let element = document.activeElement;
  while (element?.shadowRoot?.activeElement) element = element.shadowRoot.activeElement;
  const frame = ["IFRAME", "FRAME"].includes(element?.tagName);
  const editable =
    !frame &&
    !!element &&
    (element instanceof HTMLTextAreaElement ||
      (element instanceof HTMLInputElement &&
        !["checkbox", "radio", "range", "color", "file", "button", "submit", "reset", "image"].includes(element.type)) ||
      element.isContentEditable);
  return {
    frame,
    editable,
    password: element instanceof HTMLInputElement && element.type === "password",
    // Unlike that of the address, it is the one of the page around an about:blank frame.
    origin: self.origin,
  };
}`;

export const FOCUSED_ELEMENT = `function () {
  let element = document.activeElement;
  while (element?.shadowRoot?.activeElement) element = element.shadowRoot.activeElement;
  return element;
}`;
