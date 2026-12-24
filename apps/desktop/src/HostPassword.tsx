import { invoke } from "@tauri-apps/api/core";
import { Eye, EyeOff, RefreshCw } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { message, type SavedHost } from "./owner";

type Props = {
  saved?: SavedHost;
  managed: boolean;
  disabled: boolean;
  onReady: (id: string | undefined) => void;
};

const native = (request: object) => invoke<string | null>("host_password", { request });

// The actual text entry is a native child of the main window. Neither the
// value nor its length is available in React, HTML, or the save request.
function position(slot: HTMLElement) {
  const { left, top, right, bottom, width, height } = slot.getBoundingClientRect();
  const front = (x: number, y: number) => document.elementFromPoint(x, y) === slot;
  if (document.hidden || width < 40 || height < 16 ||
    !front(left + 3, top + 3) || !front(right - 3, bottom - 3) ||
    !front(left + width / 2, top + height / 2)) return null;
  const scale = window.devicePixelRatio || 1;
  const px = (v: number) => Math.max(0, Math.round(v * scale));
  return { x: px(left), y: px(top), width: px(width), height: px(height) };
}

export function HostPassword({ saved, managed, disabled, onReady }: Props) {
  const slot = useRef<HTMLDivElement>(null);
  const [revealed, reveal] = useState(false);
  const [failure, fail] = useState("");
  const [attempt, retry] = useState(0);
  const [ready, setReady] = useState(false);
  const visible = useRef(false);
  const paused = useRef(false);
  const focus = useRef(false);
  const lastPlacement = useRef("");
  const host = saved?.id;
  const revision = saved?.revision;

  useLayoutEffect(() => {
    visible.current = revealed && !disabled;
    paused.current = disabled;
    // Saving can suspend the native edit and fail before the next frame.
    // Place it again even if the form hasn't moved.
    lastPlacement.current = "";
    if (disabled) reveal(false);
  }, [revealed, disabled]);

  useEffect(() => {
    if (!revealed) return;
    const hide = () => reveal(false);
    const timer = window.setTimeout(hide, 15000);
    window.addEventListener("blur", hide);
    document.addEventListener("visibilitychange", hide);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("blur", hide);
      document.removeEventListener("visibilitychange", hide);
    };
  }, [revealed]);

  useLayoutEffect(() => {
    let stopped = false;
    let id: string | null = null;
    let animation = 0;
    lastPlacement.current = "";
    const close = () => {
      if (id) void native({ op: "close", id }).catch(() => {});
      id = null;
    };
    const failed = (e: unknown) => {
      close();
      if (stopped) return;
      onReady(undefined);
      setReady(false);
      reveal(false);
      fail(message(typeof e === "string" ? e : "password_field_unavailable"));
    };

    // Follow scrolling, dock resizing, tab changes and modal occlusion. Only
    // one placement call can be in flight and stationary frames send no IPC.
    async function follow() {
      if (stopped || !id || !slot.current) return;
      const frame = paused.current ? null : position(slot.current);
      if (!frame && visible.current) reveal(false);
      const show = !!frame && visible.current;
      const key = JSON.stringify([frame, show]);
      if (lastPlacement.current !== key || focus.current) {
        const grab = !!frame && focus.current;
        if (grab) focus.current = false;
        lastPlacement.current = key;
        await native({ op: "place", id, frame, reveal: show, focus: grab });
        if (stopped) return;
      }
      animation = requestAnimationFrame(() => void follow().catch(failed));
    }
    fail("");
    setReady(false);
    void native({ op: "open", saved: host ? { host_id: host, revision } : null, managed })
      .then(async handle => {
        id = handle;
        if (stopped) return close();
        if (!id) throw "password_field_unavailable";
        await follow();
        if (!stopped) {
          onReady(id);
          setReady(true);
        }
      }).catch(failed);
    return () => {
      stopped = true;
      cancelAnimationFrame(animation);
      onReady(undefined);
      close();
    };
  }, [host, revision, managed, attempt, onReady]);

  function activate() {
    if (!ready || disabled) return;
    if (slot.current && !position(slot.current)) slot.current.scrollIntoView({ block: "center" });
    focus.current = true;
  }
  const action = revealed ? "隐藏密码" : "显示密码";
  return <div className="wide host-password" role="group" aria-label="SSH 密码">
    <span onClick={activate}>服务器密码</span>
    <div className="host-password-box">
      <div ref={slot} className="host-password-slot" tabIndex={ready ? 0 : -1}
        aria-label="服务器密码输入框" onClick={activate} onFocus={activate}>
        {!ready && (failure ? "密码框不可用" : "正在准备输入框…")}
      </div>
      {failure ? <button type="button" className="icon-btn" title="重试" onClick={() => retry(n => n + 1)}>
        <RefreshCw />
      </button> : <button type="button" className="icon-btn" disabled={!ready || disabled}
        aria-label={action} title={action} aria-pressed={revealed} onClick={() => reveal(!revealed)}>
        {revealed ? <EyeOff /> : <Eye />}
      </button>}
    </div>
    {failure && <p role="alert">{failure}</p>}
  </div>;
}
