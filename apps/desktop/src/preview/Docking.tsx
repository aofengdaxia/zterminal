import {
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type CSSProperties,
} from "react";
import { zoneAt, type Box, type Divider, type Zone } from "./layout";

export function position(box: Box): CSSProperties {
  return {
    top: box.top * 100 + "%",
    left: box.left * 100 + "%",
    width: box.width * 100 + "%",
    height: box.height * 100 + "%",
  };
}

export function SplitHandle({ split, onResize }: { split: Divider; onResize: (ratio: number) => void }) {
  const { axis, ratio, bounds } = split;
  const vertical = axis === "x";
  const box = position(bounds);
  const style: CSSProperties = vertical
    ? { ...box, left: (bounds.left + bounds.width * ratio) * 100 + "%", width: 9 }
    : { ...box, top: (bounds.top + bounds.height * ratio) * 100 + "%", height: 9 };
  return (
    <div
      className={"resizer " + axis}
      role="separator"
      tabIndex={0}
      title="拖动调整比例，双击均分"
      aria-label={vertical ? "调整左右窗口宽度" : "调整上下窗口高度"}
      aria-orientation={vertical ? "vertical" : "horizontal"}
      aria-valuemin={20}
      aria-valuemax={80}
      aria-valuenow={Math.round(ratio * 100)}
      style={style}
      onPointerDown={(e) => {
        e.preventDefault();
        e.currentTarget.setPointerCapture(e.pointerId);
      }}
      onPointerMove={(e) => {
        if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
        const parent = e.currentTarget.parentElement!.getBoundingClientRect();
        const ratio = vertical
          ? ((e.clientX - parent.left) / parent.width - bounds.left) / bounds.width
          : ((e.clientY - parent.top) / parent.height - bounds.top) / bounds.height;
        onResize(ratio);
      }}
      onKeyDown={(e) => {
        if (e.key === (vertical ? "ArrowLeft" : "ArrowUp")) {
          e.preventDefault();
          onResize(ratio - 0.05);
        } else if (e.key === (vertical ? "ArrowRight" : "ArrowDown")) {
          e.preventDefault();
          onResize(ratio + 0.05);
        } else if (e.key === "Enter") onResize(0.5);
      }}
      onDoubleClick={() => onResize(0.5)}
    />
  );
}

type Drop = { source: string; target: string; zone: Zone | "strip" };
type Drag = {
  source: string;
  x: number;
  y: number;
  left: number;
  pointerId: number;
  strip: HTMLElement | null;
  moved: boolean;
};
export type BeginDrag = (event: ReactPointerEvent, id: string) => void;

// Horizontal movement inside the tab strip pans it. Entering the workspace starts docking.
export function useDockDrag(drop: (item: Drop) => void, hasSplit: boolean) {
  const gesture = useRef<Drag | null>(null);
  const [preview, show] = useState<Drop>();
  const action = useRef(drop);
  action.current = drop;
  useEffect(() => {
    function destination(d: Drag, event: PointerEvent): Drop | undefined {
      const { clientX: x, clientY: y } = event;
      const under = document.elementFromPoint(x, y);
      const pane = under?.closest<HTMLElement>("[data-pane]");
      if (!pane) {
        if (hasSplit && !d.strip && under?.closest(".tabs"))
          return { source: d.source, target: "", zone: "strip" };
        return;
      }
      const target = pane.dataset.pane!;
      const r = pane.getBoundingClientRect();
      const zone = zoneAt((x - r.left) / r.width, (y - r.top) / r.height);
      if (d.source === target && zone === "center") return;
      return { source: d.source, target, zone };
    }
    function stop() {
      gesture.current = null;
      show(undefined);
      document.body.classList.remove("dragging");
    }
    function move(event: PointerEvent) {
      const d = gesture.current;
      if (!d || event.pointerId !== d.pointerId) return;
      if (!d.moved && Math.hypot(event.clientX - d.x, event.clientY - d.y) < 6) return;
      d.moved = true;
      document.body.classList.add("dragging");
      if (d.strip && event.clientY <= d.strip.getBoundingClientRect().bottom) {
        d.strip.scrollLeft = d.left + d.x - event.clientX;
        show(undefined);
        return;
      }
      const item = destination(d, event);
      show((old) => (old?.target === item?.target && old?.zone === item?.zone ? old : item));
    }
    function end(event: PointerEvent) {
      const d = gesture.current;
      if (!d || event.pointerId !== d.pointerId) return;
      const item = d.moved ? destination(d, event) : undefined;
      stop();
      if (d.moved) {
        const cancel = (e: MouseEvent) => {
          e.preventDefault();
          e.stopImmediatePropagation();
        };
        window.addEventListener("click", cancel, true);
        setTimeout(() => window.removeEventListener("click", cancel, true), 0);
      }
      if (item) action.current(item);
    }
    function escape(e: KeyboardEvent) {
      if (e.key === "Escape" && gesture.current) {
        e.stopImmediatePropagation();
        stop();
      }
    }
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", end);
    window.addEventListener("pointercancel", stop);
    window.addEventListener("blur", stop);
    window.addEventListener("keydown", escape, true);
    return () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", end);
      window.removeEventListener("pointercancel", stop);
      window.removeEventListener("blur", stop);
      window.removeEventListener("keydown", escape, true);
      document.body.classList.remove("dragging");
    };
  }, [hasSplit]);
  const begin: BeginDrag = (event, source) => {
    if (event.button !== 0 || !event.isPrimary) return;
    const strip = event.currentTarget.closest<HTMLElement>(".tab-scroll");
    gesture.current = {
      source,
      x: event.clientX,
      y: event.clientY,
      left: strip?.scrollLeft ?? 0,
      strip,
      pointerId: event.pointerId,
      moved: false,
    };
  };
  return { begin, preview };
}
const descriptions = {
  top: "上方分屏",
  bottom: "下方分屏",
  left: "左侧分屏",
  right: "右侧分屏",
  center: "移到这里",
  strip: "收回标签栏",
};
export function DropPreview({ zone }: { zone: Drop["zone"] }) {
  return (
    <div className={"drop-zone " + zone}>
      <span>{descriptions[zone]}</span>
    </div>
  );
}
