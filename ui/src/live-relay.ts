/**
 * Opens the live view's sockets for the frame that shows it. The frame is sandboxed and so has no
 * origin, and some browsers, such as the one in the Claude app, don't let such a page connect to
 * this computer. `frame` is only ever connected to `castUrl`, which it could reach by itself in
 * any other browser. Returns a function that closes everything.
 */
export function relaySockets(frame: () => Window | null | undefined, castUrl: string): () => void {
  const sockets = new Set<WebSocket>();

  const onMessage = ({ source, data, ports }: MessageEvent) => {
    const [port] = ports;
    if (!port || source !== frame() || data?.type !== "openLiveSocket") return;
    const url = new URL(castUrl);
    url.search = String(data.search);
    const socket = new WebSocket(url);
    socket.binaryType = "arraybuffer";
    sockets.add(socket);
    socket.onopen = () => port.postMessage({ type: "open" });
    socket.onmessage = ({ data }) =>
      port.postMessage({ type: "message", data }, data instanceof ArrayBuffer ? [data] : []);
    socket.onerror = () => port.postMessage({ type: "error" });
    socket.onclose = () => {
      sockets.delete(socket);
      port.postMessage({ type: "close" });
    };
    port.onmessage = ({ data }) => {
      if (data.type === "close") socket.close();
      else if (socket.readyState === WebSocket.OPEN) socket.send(data.data);
    };
  };

  window.addEventListener("message", onMessage);
  return () => {
    window.removeEventListener("message", onMessage);
    for (const socket of sockets) socket.close();
  };
}
