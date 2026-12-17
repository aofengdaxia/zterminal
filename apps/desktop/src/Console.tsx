import { useEffect, useRef } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import type { Diagnostic } from "./service";

export default function Console({ state, detail }: Diagnostic) {
  const host = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const element = host.current!;
    const terminal = new Terminal({
      disableStdin: true,
      cursorInactiveStyle: "none",
      convertEol: true,
      lineHeight: 1.45,
      fontSize: 14,
      fontFamily: 'ui-monospace, "SFMono-Regular", Consolas, monospace',
      theme: {
        background: "#0c1219",
        foreground: "#c9d5df",
        green: "#68dfbb",
        brightBlack: "#95a7b8",
      },
    });
    const fit = new FitAddon();
    terminal.loadAddon(fit);
    terminal.open(element);
    fit.fit();
    const observer = new ResizeObserver(() => fit.fit());
    observer.observe(element);

    terminal.writeln("\x1b[32m❯\x1b[0m zterminal status");
    terminal.writeln(detail);
    if (state === "unavailable" || state === "preview") {
      terminal.writeln("\n\x1b[90m# 在仓库根目录启动后台\x1b[0m");
      terminal.writeln("cargo run --locked -p zterminald");
      if (state === "preview") {
        terminal.writeln("\n\x1b[90m# 停止浏览器预览后启动桌面应用\x1b[0m");
        terminal.writeln("npm --prefix apps/desktop run tauri -- dev");
      }
    }
    return () => {
      observer.disconnect();
      terminal.dispose();
    };
  }, [state, detail]);

  return <div ref={host} className="console" aria-hidden="true" />;
}
