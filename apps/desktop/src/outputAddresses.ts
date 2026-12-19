// The browser's URL parser validates IPv6 locally without DNS or a request.
// Keep the interface scope, e.g. %en0, with its address. A port, prefix
// length or timestamp must not be confused with an address.
const ipv4 = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;
const ipv6 = /(?:\b[\da-f]{1,4}:(?:[\da-f]{0,4}:){1,6}|::(?:[\da-f]{1,4}:){0,5})(?:(?:\d{1,3}\.){3}\d{1,3}|[\da-f]{0,4})(?:%[\w.-]+)?/gi;
const reference = /\[IPv[46]_\d+\]/g;
type Alias = (ip: string, version: 4 | 6) => string;

export function maskAddresses(text: string, alias: Alias = () => "<地址>") {
  return text.replace(ipv6, (ip, offset: number) => {
    // Don't interpret e.g. std::io as an IPv6 address.
    if ((ip.startsWith("::") && /\w/.test(text[offset - 1] ?? "")) ||
        /\w/.test(text[offset + ip.length] ?? "")) return ip;
    try {
      new URL("http://[" + ip.split("%")[0] + "]/");
      return alias(ip, 6);
    } catch { return ip; }
  }).replace(ipv4, ip => {
    if (ip.split(".").every(n => Number(n) <= 255 && String(Number(n)) === n)) return alias(ip, 4);
    return "<地址>";
  });
}

// Per excerpt, never a global address book. Only the masked text goes to
// the model. Resolve exact references in the read-only answer, never shell input.
export function protectOutputAddresses(source: string) {
  const labels = new Map<string, string>();
  const originals = new Map<string, string>();
  let index = 0;
  const text = maskAddresses(source, (ip, version) => {
    const known = labels.get(ip);
    if (known) return known;
    let label: string;
    do { label = "[IPv" + version + "_" + (++index) + "]"; } while (source.includes(label));
    labels.set(ip, label);
    originals.set(label, ip);
    return label;
  });
  if (!labels.size) return { text };
  const restore = (answer: string) => answer.replace(reference, label => originals.get(label) ?? label);
  // Plain ipconfig/hostname output is already the answer. Don't ask a model
  // to infer an address it cannot see, or choose one of several interfaces.
  const fields = text.replace(/^(?:inet6?\s+|ip(?:v[46])?(?:\s*地址| address)?\s*[:：=]\s*)/gim, "")
    .split(/[\s,，]+/);
  if (fields.every(field => originals.has(field))) {
    const addresses = Array.from(labels.keys());
    const family = addresses.length > 1 ? "IP" : addresses[0].includes(":") ? "IPv6" : "IPv4";
    return { text, localAnswer: family + " 地址是 " + addresses.join("、") + "。" };
  }
  return { text, restore };
}
