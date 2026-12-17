import { processes, accessLog, type Host } from "./model";

export function ProcessSnapshot({ host }: { host: Host }) {
  const bars = [
    ["CPU", host.cpu, host.cpu + "%"],
    ["Mem", host.memory, (host.memory * 0.08).toFixed(1) + "G / 8G"],
    ["Swp", 3, "61M / 2G"],
  ] as const;
  return (
    <div className="snapshot">
      <div className="snapshot-head">
        <div className="bars">
          {bars.map(([label, n, value]) => (
            <div key={label}>
              <span>{label}</span>
              <b>[</b>
              <div className="meter">
                <div style={{ width: n + "%" }} />
              </div>
              <i>{value}</i>
              <b>]</b>
            </div>
          ))}
        </div>
        <div className="uptime">
          <div>
            Tasks: <b>84</b>, <b>2</b> running
          </div>
          <div>
            Load: <b>0.72 0.58 0.41</b>
          </div>
          <div>
            Uptime: <b>18 days</b>
          </div>
        </div>
      </div>
      <div className="processes">
        {[["PID", "USER", "CPU%", "MEM%", "Command"], ...processes].map((row, i) => (
          <div key={i}>
            {row.map((text, j) => (
              <span key={j}>{text}</span>
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}

export function AccessLog() {
  return (
    <div className="log-lines">
      {accessLog.map(([time, method, path, status, elapsed]) => (
        <div key={time}>
          <span>{time}</span>
          <b>{method}</b>
          <span>{path}</span>
          <strong className={status.startsWith("2") ? "success" : "warning"}>{status}</strong>
          <i>{elapsed}</i>
        </div>
      ))}
    </div>
  );
}
