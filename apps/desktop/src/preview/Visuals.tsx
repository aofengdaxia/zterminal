import { useId } from "react";
import { Monitor, Terminal as TerminalIcon } from "lucide-react";
import { siUbuntu, siDebian, siRockylinux, siFedora } from "simple-icons";
import type { Host } from "./model";

const distros: Record<string, [string, string]> = {
  Ubuntu: [siUbuntu.path, "#ff794b"],
  Debian: [siDebian.path, "#fa628a"],
  "Rocky Linux": [siRockylinux.path, "#39cea0"],
  Fedora: [siFedora.path, "#699fff"],
};
export function Distro({
  host,
  size = 19,
  large = false,
}: {
  host: Host;
  size?: number;
  large?: boolean;
}) {
  const id = useId();
  const brand = distros[host.os];
  if (!brand) {
    const Icon = large ? TerminalIcon : Monitor;
    return <Icon color="#99a7ff" size={size} strokeWidth={large ? 1 : 1.7} />;
  }
  const [path, color] = brand;
  return (
    <svg aria-hidden viewBox="0 0 24 24" width={size} height={size} style={{ color, flexShrink: 0 }}>
      {large && (
        <defs>
          <pattern id={id} width=".625" height=".625" patternUnits="userSpaceOnUse">
            <rect x="0.035" y="0.04" width=".54" height=".51" fill={color} />
          </pattern>
        </defs>
      )}
      <path d={path} fill={large ? "url(#" + id + ")" : color} />
    </svg>
  );
}

export function Metric({
  title,
  value,
  color,
  points,
}: {
  title: string;
  value: number;
  color: string;
  points: number[];
}) {
  const id = useId();
  const line = points.map((p, i) => i * 3 + "," + (19 - p)).join(" ");
  return (
    <span className="metric">
      <span>{title}</span>
      <b>{value}%</b>
      <svg viewBox="0 0 60 21" width="56" height="20" aria-hidden>
        <defs>
          <linearGradient id={id} x1="0" x2="0" y1="0" y2="1">
            <stop stopColor={color} stopOpacity=".47" />
            <stop offset="100%" stopColor={color} stopOpacity="0" />
          </linearGradient>
        </defs>
        <polygon points={"0,21 " + line + " 60,21"} fill={"url(#" + id + ")"} />
        <polyline fill="none" stroke={color} strokeWidth="1.3" strokeLinejoin="round" points={line} />
      </svg>
    </span>
  );
}
