import { Channel, invoke } from "@tauri-apps/api/core";
import { createContext, useContext, useEffect, useEffectEvent, useLayoutEffect, useState } from "react";
import { hasTransfers } from "./transferTasks";
import { Modal } from "./preview/Views";
import type { Tab } from "./preview/layout";

type Check = () => string | undefined;
type Checks = Map<string, Set<Check>>;
export const PaneCloseScope = createContext<{ id: string; checks: Checks } | null>(null);

// Read the pane's current state at close time. Hidden tabs stay mounted, and
// multiple controls (e.g. a row editor and a pending batch) can both be dirty.
export function useCloseWarning(warning: string | undefined | Check) {
  const scope = useContext(PaneCloseScope);
  const id = scope?.id;
  const checks = scope?.checks;
  useLayoutEffect(() => {
    if (!checks || !id || !warning) return;
    const check = typeof warning === "function" ? warning : () => warning;
    const group = checks.get(id) ?? new Set<Check>();
    group.add(check);
    checks.set(id, group);
    return () => {
      group.delete(check);
      if (!group.size) checks.delete(id);
    };
  }, [checks, id, warning]);
}

type Request = { tab: string } | { window: number };
type Warning = { id: string; name: string; reasons: string[] };

export function useCloseGuard(
  live: boolean, tabs: Tab[], title: (tab: Tab) => string,
  remove: (id: string) => void, report: (message: string) => void, refocus: () => void,
) {
  const [checks] = useState<Checks>(() => new Map());
  const [pending, setPending] = useState<{ request: Request; warnings: Warning[] }>();

  function warningsFor(request: Request) {
    const warnings: Warning[] = [];
    for (const tab of tabs) {
      if ("tab" in request && tab.id !== request.tab) continue;
      const reasons: string[] = [];
      for (const check of checks.get(tab.id) ?? []) {
        const reason = check();
        if (reason) reasons.push(reason);
      }
      if (reasons.length) warnings.push({ id: tab.id, name: title(tab), reasons });
    }
    if ("window" in request && hasTransfers()) {
      warnings.push({ id: "transfers", name: "文件传送", reasons: ["退出应用可能中断传输。请先在任务记录中暂停并核对状态。"] });
    }
    return warnings;
  }
  function resolve(request: Request, proceed: boolean) {
    if ("tab" in request) {
      if (proceed) remove(request.tab);
    } else {
      void invoke("resolve_window_close", { ticket: request.window, proceed })
        .catch(() => report("未能完成关闭请求，请重试。"));
    }
  }
  function requestClose(request: Request) {
    if (pending) return resolve(request, false);
    const warnings = warningsFor(request);
    if (warnings.length) setPending({ request, warnings });
    else resolve(request, true);
  }
  const onWindowClose = useEffectEvent((ticket: number) => requestClose({ window: ticket }));
  useEffect(() => {
    if (!live) return;
    // Use a dedicated native channel. General Tauri events include file paths.
    const frame = requestAnimationFrame(async () => {
      try {
        const receiver = new Channel<number>(onWindowClose);
        await invoke("watch_window_close", { receiver });
      } catch {
        report("窗口关闭保护未启动，请先保存工作再退出。");
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [live, report]);

  function respond(proceed: boolean) {
    if (!pending) return;
    const { request, warnings } = pending;
    // A job in another pane could have started while the modal was open.
    if (proceed) {
      const now = warningsFor(request);
      if (now.some(w => w.reasons.some(r => !warnings.find(old => old.id === w.id)?.reasons.includes(r)))) {
        setPending({ request, warnings: now });
        return;
      }
    }
    setPending(undefined);
    resolve(request, proceed);
    // WebKit returns focus to the tab's × after dismissing a native dialog.
    // Wait until that restoration is done before resuming terminal input.
    if (!proceed) requestAnimationFrame(refocus);
  }
  const label = pending && "window" in pending.request ? "关闭窗口" : "关闭标签";
  return {
    checks,
    closeTab: (tab: string) => requestClose({ tab }),
    prompt: pending && (
      <Modal title={label + "？"} close={() => respond(false)}>
        <div className="close-warnings">
          {pending.warnings.map(({ id, name, reasons }) => (
            <div key={id}>
              <strong>{name}</strong>
              {reasons.map((reason, i) => <p key={i}>{reason}</p>)}
            </div>
          ))}
        </div>
        <div className="modal-actions">
          <button className="secondary" onClick={() => respond(false)}>取消</button>
          <button className="secondary close-anyway" onClick={() => respond(true)}>仍然{label}</button>
        </div>
      </Modal>
    ),
  };
}
