import { randomBytes, webcrypto } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Encrypts what the live view in a chat sends and gets, so that the app and the servers between
 * only see that something was sent. The view has the server's public key in its page, and checks
 * that the other end is this server. The same steps are in public/view-channel.js.
 */

const { subtle } = webcrypto;
const DAY_MS = 24 * 60 * 60_000;
const KEY_AGE_MS = 90 * DAY_MS;
/** Views that were opened before the change still have the old key. */
const OLD_KEY_MS = DAY_MS;
/** Longer than a view uses one, in case it stops renewing. */
const CHANNEL_AGE_MS = 10 * 60_000;
const SIGNATURE = { name: "ECDSA", hash: "SHA-256" };
const CURVE = "P-256";
/** Everything the view sends has this size, so that it doesn't show what a person does. */
export const SENT_BYTES = 2048;
const PICTURE_BYTES = 16 * 1024;

export type Lane = "watch" | "act";
const LANES: Lane[] = ["watch", "act"];

interface StoredKey {
  id: string;
  createdAt: number;
  privateKey: webcrypto.JsonWebKey;
}

const toText = (bytes: ArrayBuffer | Uint8Array) =>
  Buffer.from(bytes as Uint8Array).toString("base64url");
const toBytes = (text: string) => new Uint8Array(Buffer.from(text, "base64url"));
const utf8 = (text: string) => new TextEncoder().encode(text);

/** The key that proves which server this is. It outlives the process, and is replaced at times. */
export class SigningKeys {
  private keys: StoredKey[] = [];
  private changing: Promise<unknown> = Promise.resolve();

  private constructor(
    private readonly file: string | undefined,
    private readonly now: () => number,
  ) {}

  /** Without a folder, the key is lost with the process and open views have to be opened again. */
  static async open(dir?: string, now = Date.now): Promise<SigningKeys> {
    const file = dir && join(dir, "view-keys.json");
    const signing = new SigningKeys(file, now);
    if (file && existsSync(file)) {
      try {
        signing.keys = JSON.parse(readFileSync(file, "utf8"));
      } catch {
        // A new key only means that open views have to be opened again.
      }
    }
    await signing.current();
    return signing;
  }

  /** What belongs into the page of the view. */
  async publicKey(): Promise<{ id: string; x: string; y: string }> {
    const { id, privateKey } = await this.current();
    return { id, x: privateKey.x!, y: privateKey.y! };
  }

  /** Undefined when the view's key is too old. */
  async sign(id: string, data: Uint8Array): Promise<string | undefined> {
    await this.current();
    const index = this.keys.findIndex((key) => key.id === id);
    const replacedAt = this.keys[index - 1]?.createdAt ?? Infinity;
    if (index < 0 || this.now() > replacedAt + OLD_KEY_MS) return undefined;
    const key = await subtle.importKey(
      "jwk",
      this.keys[index]!.privateKey,
      { name: "ECDSA", namedCurve: CURVE },
      false,
      ["sign"],
    );
    return toText(await subtle.sign(SIGNATURE, key, data));
  }

  /** The newest key comes first. */
  private current(): Promise<StoredKey> {
    const result = this.changing.then(async () => {
      const newest = this.keys[0];
      if (newest && this.now() < newest.createdAt + KEY_AGE_MS) return newest;
      const pair = await subtle.generateKey({ name: "ECDSA", namedCurve: CURVE }, true, ["sign"]);
      const { kty, crv, x, y, d } = await subtle.exportKey("jwk", pair.privateKey);
      const key: StoredKey = {
        id: randomBytes(6).toString("base64url"),
        createdAt: this.now(),
        privateKey: { kty, crv, x, y, d },
      };
      this.keys = [key, ...this.keys.slice(0, 1)];
      this.save();
      return key;
    });
    this.changing = result.catch(() => undefined);
    return result;
  }

  private save(): void {
    if (!this.file) return;
    mkdirSync(join(this.file, ".."), { recursive: true });
    const next = `${this.file}.new`;
    writeFileSync(next, JSON.stringify(this.keys), { mode: 0o600 });
    chmodSync(next, 0o600);
    renameSync(next, this.file);
  }
}

/** Both ends agree on everything that is in here, or they get different keys. */
const transcript = (parts: string[]) => utf8(["steel-live-view-1", ...parts].join("|"));

/** What was sent twice, out of order, changed or for another channel. */
export class BadMessage extends Error {}

/** The server's end of one view's connection. Its keys are only ever in memory. */
export class ViewChannel {
  private readonly last: Record<Lane, number> = { watch: 0, act: 0 };
  usedAt: number;

  private constructor(
    readonly id: string,
    private readonly keys: Record<string, webcrypto.CryptoKey>,
    private readonly openedAt: number,
    private readonly now: () => number,
  ) {
    this.usedAt = openedAt;
  }

  /** Undefined when the view's signing key is too old. Throws when its own key is no key. */
  static async open(
    signing: SigningKeys,
    { keyId, viewKey, browserKey }: { keyId: string; viewKey: string; browserKey: string },
    now = Date.now,
  ): Promise<{ channel: ViewChannel; offer: object } | undefined> {
    const pair = await subtle.generateKey({ name: "ECDH", namedCurve: CURVE }, false, [
      "deriveBits",
    ]);
    const id = randomBytes(12).toString("base64url");
    const serverKey = toText(await subtle.exportKey("raw", pair.publicKey));
    const browser = toText(await subtle.digest("SHA-256", utf8(browserKey)));
    const agreed = transcript([keyId, id, viewKey, serverKey, browser]);
    const signature = await signing.sign(keyId, agreed);
    if (!signature) return undefined;

    const other = await subtle
      .importKey("raw", toBytes(viewKey), { name: "ECDH", namedCurve: CURVE }, false, [])
      .catch(() => {
        throw new BadMessage("Not a key");
      });
    const secret = await subtle.deriveBits({ name: "ECDH", public: other }, pair.privateKey, 256);
    const base = await subtle.importKey("raw", secret, "HKDF", false, ["deriveKey"]);
    const salt = await subtle.digest("SHA-256", agreed);
    const keys = Object.fromEntries(
      await Promise.all(
        LANES.flatMap((lane) =>
          (["sent", "answer"] as const).map(async (kind) => {
            const name = `${lane}-${kind}`;
            const key = await subtle.deriveKey(
              { name: "HKDF", hash: "SHA-256", salt, info: utf8(name) },
              base,
              { name: "AES-GCM", length: 256 },
              false,
              [kind === "sent" ? "decrypt" : "encrypt"],
            );
            return [name, key] as const;
          }),
        ),
      ),
    );
    return {
      channel: new ViewChannel(id, keys, now(), now),
      offer: { channel: id, server_key: serverKey, signature },
    };
  }

  get isOld(): boolean {
    return this.now() > this.openedAt + CHANNEL_AGE_MS;
  }

  /** Each number works once, and only upwards, so nothing that was recorded can be sent again. */
  async read(lane: Lane, number: number, data: string): Promise<unknown> {
    let content: Uint8Array;
    try {
      content = new Uint8Array(
        await subtle.decrypt(
          this.cipher(lane, "sent", number),
          this.keys[`${lane}-sent`]!,
          toBytes(data),
        ),
      );
    } catch {
      throw new BadMessage("Could not be read");
    }
    // After the await, so that two copies at the same time can't both pass.
    if (number <= this.last[lane]) throw new BadMessage("Sent before");
    this.last[lane] = number;
    if (content.length % SENT_BYTES !== 0) throw new BadMessage("Has another size");
    this.usedAt = this.now();
    return unpack(content).value;
  }

  /** Answers the message with this number. Only once, as the cipher needs. */
  async answer(lane: Lane, number: number, value: object, picture?: Uint8Array): Promise<string> {
    const content = pack(value, picture, lane === "watch" ? PICTURE_BYTES : SENT_BYTES);
    return toText(
      await subtle.encrypt(
        this.cipher(lane, "answer", number),
        this.keys[`${lane}-answer`]!,
        content,
      ),
    );
  }

  private cipher(lane: Lane, kind: "sent" | "answer", number: number) {
    const iv = new Uint8Array(12);
    new DataView(iv.buffer).setBigUint64(4, BigInt(number));
    return { name: "AES-GCM", iv, additionalData: utf8(`${this.id}|${lane}|${kind}|${number}`) };
  }
}

/** The length of the text, the text, the picture, and zeros up to a multiple of `size`. */
export function pack(value: object, picture: Uint8Array = new Uint8Array(), size: number) {
  const text = utf8(JSON.stringify({ ...value, picture: picture.length }));
  const length = 4 + text.length + picture.length;
  const packed = new Uint8Array(Math.ceil(length / size) * size);
  new DataView(packed.buffer).setUint32(0, text.length);
  packed.set(text, 4);
  packed.set(picture, 4 + text.length);
  return packed;
}

export function unpack(content: Uint8Array): { value: any; picture: Uint8Array } {
  const length = new DataView(content.buffer, content.byteOffset).getUint32(0);
  const value = JSON.parse(new TextDecoder().decode(content.subarray(4, 4 + length)));
  const start = 4 + length;
  return { value, picture: content.subarray(start, start + (value.picture ?? 0)) };
}
