// Include the two fonts and the SQL library bundled separately in a worker.
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

const dir = process.argv[2];
const path = join(dir, "index.html");
const html = await readFile(path, "utf8");
const notices = await Promise.all(
  [
    "../../LICENSE",
    join(dir, ".vite", "license.md"),
    "node_modules/@fontsource-variable/inter/LICENSE",
    "node_modules/@fontsource-variable/jetbrains-mono/LICENSE",
    "node_modules/sql.js/LICENSE",
  ].map((file) => readFile(file, "utf8")),
);
const text = notices.join("\n\n").replaceAll("&", "&amp;").replaceAll("<", "&lt;");
// Inline HTML parsers and syntax highlighters can contain a literal closing
// body tag. Inserting notices inside that JavaScript breaks the offline app.
const end = html.lastIndexOf("</body>");
if (end === -1) throw new Error("Missing closing body tag");
await writeFile(path, html.slice(0, end) + '<pre hidden id="licenses">' + text + "</pre>" + html.slice(end));
