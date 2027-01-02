/** For the tests. */
export interface OpenChannel {
  id: string;
  openedAt: number;
  send(
    lane: "watch" | "act",
    value: object,
    call: (sent: object) => Promise<any>,
  ): Promise<{ value: any; picture?: Uint8Array }>;
}
export function toText(bytes: Uint8Array): string;
export function openChannel(
  server: { id: string; x: string; y: string },
  browserKey: string,
  offerFor: (keys: object) => Promise<any>,
): Promise<OpenChannel | { send?: undefined; status: string; reason?: string }>;
