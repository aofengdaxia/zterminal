// Parse only the target. Do not delegate to URL for DNS names (it would
// silently rewrite decimal addresses, strip credentials and accept paths).
export type SshTarget = { address: string; port?: number; login?: string };

export function parseSshAddress(input: string): SshTarget | undefined {
  const text = input.trim();
  if (!text || text.length > 345 || /[\s\p{Cc}\p{Cf}]/u.test(text)) return;
  const body = text.replace(/^ssh:\/\//i, "");
  const parts = body.split("@");
  if (parts.length > 2) return;
  const login = parts.length === 2 ? parts[0] : undefined;
  if (login !== undefined && !/^[a-z0-9_.-]{1,64}$/i.test(login)) return;
  const host = parts.at(-1)!;
  const bracket = host.match(/^\[([:\da-f.]+)](?::(\d{1,5}))?$/i);
  const ipv6 = !!bracket || host.indexOf(":") !== host.lastIndexOf(":");
  let address: string;
  let digits: string | undefined;
  if (ipv6) {
    address = bracket?.[1] ?? host;
    digits = bracket?.[2];
    if (!/^[\da-f:.]+$/i.test(address) || !address.includes(":")) return;
    try { new URL("http://[" + address + "]/"); } catch { return; }
  } else {
    const match = host.match(/^([a-z0-9.-]+)(?::(\d{1,5}))?$/i);
    if (!match) return;
    [, address, digits] = match;
    if (address.length > 253 || address.replace(/\.$/, "").split(".")
      .some(p => p.length < 1 || p.length > 63 || p.startsWith("-") || p.endsWith("-"))) return;
    if (/^[\d.]+$/.test(address) && (address.split(".").length !== 4 ||
      address.split(".").some(p => Number(p) > 255 || String(Number(p)) !== p))) return;
  }
  if (digits && (Number(digits) < 1 || Number(digits) > 65535)) return;
  return { address, ...(login ? { login } : {}), ...(digits ? { port: Number(digits) } : {}) };
}

export function targetConflicts(current: Required<SshTarget>, next: SshTarget) {
  return !!((next.login && current.login && next.login !== current.login) ||
    (next.port && current.port && current.port !== 22 && next.port !== current.port));
}

export function targetLabel({ address, port, login }: Required<SshTarget>) {
  return (login ? login + "@" : "") + (address.includes(":") ? "[" + address + "]" : address) + ":" + port;
}
