// Only assemble paths, never interpret commands, globs or environment variables.
export const joinPath = (dir: string, name: string) => dir.replace(/\/+$/, "") + "/" + name;
export const isRoot = (dir: string) => dir === "/" || dir === "~/" || dir === "@/";

export function resolveAddress(value: string, current: string, home: string) {
  if (!value.trim()) return current;
  const expanded = /^~(\/|$)/.test(value) ? joinPath(home, value.slice(2)) : value;
  const absolute = /^\/|^[@~](\/|$)/.test(expanded) ? expanded : joinPath(current, expanded);
  const [root, ...segments] = absolute.split("/");
  const path: string[] = [];
  for (const part of segments) {
    if (part === "..") path.pop();
    else if (part && part !== ".") path.push(part);
  }
  return root + "/" + path.join("/");
}

export function validName(name: string) {
  return !!name.trim() && name !== "." && name !== ".." && new TextEncoder().encode(name).length <= 255 &&
    !/[/\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(name);
}
