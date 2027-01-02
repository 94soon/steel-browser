/**
 * The live view's end of the encrypted channel. The server's end is src/mcp/view-channel.ts,
 * which explains the steps. This file is put into the page of the view.
 */
const SENT_BYTES = 2048;
const curve = { name: "ECDH", namedCurve: "P-256" };
const utf8 = (text) => new TextEncoder().encode(text);

export function toText(bytes) {
  let text = "";
  // Too many arguments at once would overflow the stack.
  for (let i = 0; i < bytes.length; i += 0x8000) {
    text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(text);
}
const toUrlText = (bytes) =>
  toText(new Uint8Array(bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const toBytes = (text) =>
  Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

/** Throws when the answer doesn't come from the server that made this page. */
export async function openChannel(server, browserKey, offerFor) {
  const { subtle } = crypto;
  const pair = await subtle.generateKey(curve, false, ["deriveBits"]);
  const viewKey = toUrlText(await subtle.exportKey("raw", pair.publicKey));
  const offer = await offerFor({ key_id: server.id, view_key: viewKey });
  if (!offer.channel) return offer;

  const browser = toUrlText(await subtle.digest("SHA-256", utf8(browserKey)));
  const agreed = utf8(
    ["steel-live-view-1", server.id, offer.channel, viewKey, offer.server_key, browser].join("|"),
  );
  const signer = await subtle.importKey(
    "jwk",
    { kty: "EC", crv: "P-256", x: server.x, y: server.y },
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["verify"],
  );
  const real = await subtle.verify(
    { name: "ECDSA", hash: "SHA-256" },
    signer,
    toBytes(offer.signature),
    agreed,
  );
  if (!real) throw new Error("This is another server");

  const other = await subtle.importKey("raw", toBytes(offer.server_key), curve, false, []);
  const secret = await subtle.deriveBits({ name: "ECDH", public: other }, pair.privateKey, 256);
  const base = await subtle.importKey("raw", secret, "HKDF", false, ["deriveKey"]);
  const salt = await subtle.digest("SHA-256", agreed);
  const derive = (name, use) =>
    subtle.deriveKey(
      { name: "HKDF", hash: "SHA-256", salt, info: utf8(name) },
      base,
      { name: "AES-GCM", length: 256 },
      false,
      [use],
    );
  const cipher = (lane, kind, number) => {
    const iv = new Uint8Array(12);
    new DataView(iv.buffer).setBigUint64(4, BigInt(number));
    const additionalData = utf8(`${offer.channel}|${lane}|${kind}|${number}`);
    return { name: "AES-GCM", iv, additionalData };
  };
  const lanes = {};
  for (const lane of ["watch", "act"]) {
    lanes[lane] = {
      number: 0,
      sent: await derive(`${lane}-sent`, "encrypt"),
      answer: await derive(`${lane}-answer`, "decrypt"),
    };
  }

  return {
    id: offer.channel,
    openedAt: Date.now(),
    /** Resolves with the answer's value and picture, or with a bare status of the server. */
    async send(lane, value, call) {
      const { sent, answer } = lanes[lane];
      // Never used twice, also when the call fails.
      const number = ++lanes[lane].number;
      const text = utf8(JSON.stringify(value));
      const content = new Uint8Array(Math.ceil((4 + text.length) / SENT_BYTES) * SENT_BYTES);
      new DataView(content.buffer).setUint32(0, text.length);
      content.set(text, 4);
      const data = toUrlText(await subtle.encrypt(cipher(lane, "sent", number), sent, content));
      const result = await call({ channel: offer.channel, lane, number, data });
      if (!result.data) return { value: result };
      const plain = new Uint8Array(
        await subtle.decrypt(cipher(lane, "answer", number), answer, toBytes(result.data)),
      );
      const length = new DataView(plain.buffer).getUint32(0);
      const answered = JSON.parse(new TextDecoder().decode(plain.subarray(4, 4 + length)));
      const start = 4 + length;
      return { value: answered, picture: plain.subarray(start, start + answered.picture) };
    },
  };
}
