import { CornerDownLeft } from "lucide-react";
import { resolveAddress } from "./filePaths";

export function FileAddress({ local = false, current, home, disabled, draft, edit, reset, navigate }: {
  draft?: string; edit: (value: string) => void; reset: () => void;
  local?: boolean; current: string; home: string; disabled: boolean; navigate: (path: string) => void;
}) {
  const label = (local ? "本机" : "远程") + "地址栏";
  return (
    <label className="file-address" title={current + " · 输入目录后按回车跳转"}>
      <input value={draft ?? current} aria-label={label} placeholder="输入目录后回车" spellCheck={false}
        autoComplete="off" disabled={disabled} onFocus={e => e.currentTarget.select()}
        onChange={e => edit(e.target.value)}
        onKeyDown={e => {
          if (e.nativeEvent.isComposing) return;
          if (e.key !== "Enter" && e.key !== "Escape") return;
          e.preventDefault();
          e.stopPropagation();
          const path = resolveAddress(e.currentTarget.value, current, home);
          e.currentTarget.blur();
          if (e.key === "Enter") navigate(path);
          else reset();
        }} />
      <CornerDownLeft />
    </label>
  );
}
