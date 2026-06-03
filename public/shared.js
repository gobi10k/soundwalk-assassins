// Minimal reconnecting-ish WS helper shared by player + master pages.
export function connectWS({ onJSON, onBinary, onOpen, onClose }) {
  const proto = location.protocol === "https:" ? "wss" : "ws";
  const ws = new WebSocket(`${proto}://${location.host}/ws`);
  ws.binaryType = "arraybuffer";
  ws.addEventListener("open", () => onOpen && onOpen());
  ws.addEventListener("close", () => onClose && onClose());
  ws.addEventListener("message", (ev) => {
    if (typeof ev.data === "string") {
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      onJSON && onJSON(msg);
    } else {
      onBinary && onBinary(ev.data); // ArrayBuffer (audio)
    }
  });
  return {
    ws,
    sendJSON: (obj) => ws.readyState === 1 && ws.send(JSON.stringify(obj)),
    sendBinary: (buf) => ws.readyState === 1 && ws.send(buf),
  };
}
