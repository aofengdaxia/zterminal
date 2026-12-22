import { useContext, useEffect, useEffectEvent, useRef, useState, type PointerEvent } from "react";
import { FileEditorPanel } from "./editor/client";
import { watchDrops, type DropNotice } from "./fileDrop";
import { macShortcuts, type SavedHost } from "./owner";
import { FilePane } from "./FilePane";
import { FileTransfers } from "./FileTransfers";
import { useFileDirectory, type Row, type Side, type LastDirectory } from "./useFileDirectory";
import { useFileOperations } from "./useFileOperations";
import "./file-manager.css";

type Drag = { side: Side; rows: Row[]; pointer: number; x: number; y: number; moved: boolean };

export function MacFileManager({
  host,
  session,
  reconnect,
  tasks,
  restore,
}: {
  host: SavedHost;
  session: string;
  tasks: () => void;
  reconnect: () => void;
  restore: { current: LastDirectory | undefined };
}) {
  const local = useFileDirectory({ side: "local", session });
  const remote = useFileDirectory({ side: "remote", session }, restore);
  const actions = useFileOperations(session, host.profile.alias, local, remote);
  const { busy, planned, blocked, uploadable, downloadable, upload, send, fail } = actions;
  const container = useRef<HTMLElement>(null);
  const gesture = useRef<Drag | undefined>(undefined);
  const [over, hover] = useState<Side>();
  const [dragging, drag] = useState<Side>();
  const panel = useContext(FileEditorPanel);
  // Keep each directory mounted, including its current page and selection.
  // Opening a document makes room for it without losing the browsing layout.
  const [folded, fold] = useState({ browsing: false, editing: true });
  const mode = panel?.expanded ? "editing" : "browsing";
  const localHidden = folded[mode] && !local.unresolved;
  const destinationName = local.dir && actions.hasDestination
    ? [local.dir.label, local.dir.path].filter(Boolean).join(" · ")
    : undefined;

  function hitSide(hit: Element | null) {
    const target = hit?.closest<HTMLElement>("[data-file-side]");
    return target && container.current?.contains(target) ? (target.dataset.fileSide as Side) : undefined;
  }

  // The native window supplies a native one-use ticket. Never treat browser data as a path.
  const dropped = useEffectEvent((event: DropNotice, hit: Element | null) => {
    const inside = hitSide(hit) === "remote";
    hover(inside && event.kind === "hover" && uploadable ? "remote" : undefined);
    if (!inside || event.kind !== "drop") return;
    if (!event.token) return fail("每次从 " + (macShortcuts() ? "Finder" : "系统文件管理器") + " 可拖入 1 至 96 个普通文件。");
    if (local.unresolved || remote.unresolved) return fail("地址尚未确认，请先打开目录或选择保留原目录。");
    if (blocked) return fail("正在读取目录或处理任务，请稍后再拖入。");
    void upload(event.token, event.count);
  });
  useEffect(() => watchDrops((event, hit) => dropped(event, hit)), []);

  // Pointer capture works even when the native WebView owns OS file drops.
  function begin(e: PointerEvent<HTMLButtonElement>, side: Side, rows: Row[]) {
    if (e.button !== 0 || !e.isPrimary || gesture.current || blocked) return;
    gesture.current = { side, rows, pointer: e.pointerId, x: e.clientX, y: e.clientY, moved: false };
    e.currentTarget.setPointerCapture(e.pointerId);
  }
  function destination(e: PointerEvent) {
    const side = hitSide(document.elementFromPoint(e.clientX, e.clientY));
    if (!side || side === gesture.current?.side) return;
    if (side === "local" ? downloadable : uploadable) return side;
  }
  function move(e: PointerEvent) {
    const current = gesture.current;
    if (!current || current.pointer !== e.pointerId) return;
    if (!current.moved && Math.hypot(e.clientX - current.x, e.clientY - current.y) < 5) return;
    current.moved = true;
    drag(current.side);
    hover(destination(e));
  }
  function reset() {
    gesture.current = undefined;
    drag(undefined);
    hover(undefined);
  }
  function finish(e: PointerEvent) {
    const current = gesture.current;
    if (!current || current.pointer !== e.pointerId) return;
    const accepted = current.moved && destination(e);
    reset();
    if (accepted) void send(current.side, current.rows);
  }
  useEffect(() => {
    window.addEventListener("blur", reset);
    return () => window.removeEventListener("blur", reset);
  }, []);

  return (
    <section
      ref={container}
      className={"remote-files file-manager" + (dragging ? " dragging" : "")}
      aria-label={"文件传送 · " + host.profile.alias}
      onPointerMove={move}
      onPointerUp={finish}
      onPointerCancel={reset}
      onLostPointerCapture={reset}
      onKeyDownCapture={(e) => {
        if (e.key === "Escape" && gesture.current) {
          e.stopPropagation();
          reset();
        }
      }}
    >
      <div className="fm-columns" data-local-hidden={localHidden}>
        {[local, remote].map((folder) => (
          <FilePane
            session={session}
            key={folder.side}
            folder={folder}
            host={host}
            busy={!!busy || planned || (folder.side === "remote" && local.loading)}
            activeDrop={over === folder.side}
            localHidden={localHidden}
            toggleLocal={() => fold(old => ({ ...old, [mode]: !old[mode] }))}
            destination={destinationName}
            actions={actions}
            reconnect={reconnect}
            begin={begin}
          />
        ))}
      </div>
      <FileTransfers actions={actions} dragging={dragging} tasks={tasks} />
    </section>
  );
}
