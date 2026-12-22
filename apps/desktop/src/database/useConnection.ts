import { useEffect, useRef, useState } from "react";
import { sshHost } from "./connectionFields";
import { Channel } from "@tauri-apps/api/core";
import { personalHosts, localTerminalSupported, type SavedHost } from "../owner";
import {
  request,
  errorText,
  closeSession,
  type Stage,
  type Connect,
  type TestConnection,
  type Connection,
  type Profile,
  type Session,
  type Probe,
} from "./client";

type Report = Probe & { profile: Profile; saved?: Connection };
type ErrorInfo = { message: string; stage?: Stage; code?: string; failed?: Connection };
type Pending = {
  saved?: Connection;
  id: string;
  stage?: Stage;
  title: string;
  start: number;
  cancel?: boolean;
};
function release(ticket?: string | null) {
  if (ticket) void request({ op: "release", ticket }).catch(() => {});
}
function cancel(attempt: string) {
  return request({ op: "cancel_connect", attempt }).catch(() => {});
}
function attemptId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export function useConnection(connected: (session: Session) => void) {
  const [saved, setSaved] = useState<Connection[]>([]);
  const [hosts, setHosts] = useState<SavedHost[]>([]);
  const [loading, load] = useState(true);
  const [pending, setPending] = useState<Pending>();
  const [error, fail] = useState<ErrorInfo>();
  const [report, show] = useState<Report>();
  const [notice, hint] = useState("");
  const current = useRef<string | undefined>(undefined);
  const stopping = useRef<string | undefined>(undefined);
  const ticket = useRef<string | null>(null);
  const listVersion = useRef(0);
  const active = useRef(true);

  async function refresh() {
    const turn = ++listVersion.current;
    load(true);
    try {
      const [list, ssh] = await Promise.all([
        request<Connection[]>({ op: "list" }),
        localTerminalSupported() ? personalHosts({ op: "list" }) : undefined,
      ]);
      if (turn !== listVersion.current) return;
      setSaved(list);
      if (ssh?.kind === "hosts") setHosts(ssh.hosts);
      else if (ssh?.kind === "error") hint("无法读取 SSH 主机，仍可使用直连。请稍后刷新。");
    } catch (e) {
      if (turn === listVersion.current) fail({ message: errorText(e) });
    } finally {
      if (turn === listVersion.current) load(false);
    }
  }
  useEffect(() => {
    active.current = true;
    void refresh();
    return () => {
      active.current = false;
      listVersion.current++;
      if (current.current) void cancel(current.current);
      current.current = undefined;
      release(ticket.current);
    };
  }, []);
  useEffect(() => {
    if (!report?.ticket) return;
    const timer = setTimeout(() => {
      if (report.ticket === ticket.current) {
        release(ticket.current);
        ticket.current = null;
        show(undefined);
        hint("测试已过期。可以直接连接或重新测试。");
      }
    }, 120000);
    return () => clearTimeout(timer);
  }, [report]);
  function reset() {
    release(ticket.current);
    ticket.current = null;
    show(undefined);
    fail(undefined);
    hint("");
  }
  function stopped() {
    if (!pending || pending.cancel) return;
    stopping.current = pending.id;
    setPending({ ...pending, cancel: true });
    void cancel(pending.id);
  }
  async function dial(action: Connect | TestConnection, profile: Profile, saved?: Connection) {
    if (current.current) return;
    if (action.op === "enter") ticket.current = null;
    reset();
    const id = attemptId();
    current.current = id;
    const title = (action.op === "test" ? "正在测试" : "正在连接") + " · " + profile.name;
    setPending({ id, title, saved, start: Date.now() });
    const progress = new Channel<Stage>();
    let stage: Stage | undefined;
    progress.onmessage = (value) => {
      if (current.current !== id || stopping.current === id) return;
      stage = value;
      setPending((p) => (p?.id === id ? { ...p, stage: value } : p));
    };
    try {
      if (action.op === "test") {
        const check = await request<Probe>(action, id, progress);
        if (current.current !== id || stopping.current === id) {
          if (active.current) hint("已取消连接。");
          release(check.ticket);
          return;
        }
        ticket.current = check.ticket;
        show({ ...check, profile, saved });
      } else {
        const session = await request<Session>(action, id, progress);
        if (current.current !== id || stopping.current === id) {
          if (active.current) {
            const saved = action.op !== "open" && action.save;
            hint(saved ? "登录已完成，已断开会话。请核对已保存的连接。" : "已取消连接。");
            if (saved) void refresh();
          }
          closeSession(session.id);
          return;
        }
        connected({ ...session, via: sshHost(session.profile, hosts)?.alias });
      }
    } catch (e) {
      if (current.current !== id) return;
      const message = errorText(e);
      if (message === "已取消操作。" || message === "已取消连接。") hint(message);
      else fail({ message, stage, code: typeof e === "string" ? e : undefined, failed: saved });
    } finally {
      progress.onmessage = () => {};
      if (current.current === id) {
        current.current = undefined;
        setPending(undefined);
      }
    }
  }
  async function forget(item: Connection) {
    if (current.current) return;
    reset();
    const id = attemptId();
    current.current = id;
    setPending({ id, title: "等待系统确认", start: Date.now(), cancel: true });
    try {
      await request({ op: "forget", key: item.id });
      if (active.current) {
        setSaved((list) => list.filter((c) => c.id !== item.id));
        hint("已移除本机连接「" + item.profile.name + "」。");
      }
      return true;
    } catch (e) {
      if (active.current && errorText(e) !== "已取消操作。") fail({ message: errorText(e) });
      return false;
    } finally {
      if (current.current === id) {
        current.current = undefined;
        setPending(undefined);
      }
    }
  }
  return {
    saved,
    hosts,
    loading,
    refresh,
    pending,
    stopped,
    dial,
    forget,
    report,
    reset,
    error,
    fail,
    notice,
    hint,
  };
}
