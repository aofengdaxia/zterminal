import { Channel, invoke } from "@tauri-apps/api/core";

export type DropNotice =
  | { kind: "hover"; x: number; y: number }
  | { kind: "leave" }
  | { kind: "drop"; x: number; y: number; token: string | null; count?: number };

const panes = new Set<(event: DropNotice, hit: Element | null) => void>();
let registered = false;

// The main window shares a single private receiver. Never listen for native
// file paths or accept a browser DataTransfer as an upload capability.
export function watchDrops(handle: (event: DropNotice, hit: Element | null) => void) {
  panes.add(handle);
  if (!registered) {
    const receiver = new Channel<DropNotice>();
    receiver.onmessage = (event) => {
      // Wry uses GTK widget coordinates and AppKit view points, both logical.
      const hit = event.kind === "leave" ? null : document.elementFromPoint(event.x, event.y);
      for (const pane of panes) pane(event, hit);
    };
    registered = true;
    void invoke("watch_drops", { receiver }).catch(() => { registered = false; });
  }
  return () => { panes.delete(handle); };
}
