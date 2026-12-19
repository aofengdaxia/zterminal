import assert from "node:assert/strict";
import test from "node:test";
import { buildGrant, newDraft } from "../src/accessForm.ts";

const host = { id: "host", revision: "v1" };
const check = { ...newDraft(), account: "12003", path: "/usr/local/check", scope: "orders" };
const file = { ...check, path: "/srv/report 订单.csv", bytes: "1073741824", sha256: "AB".repeat(32) };

test("the reviewed host revision and account apply to exactly one action", () => {
  const grant = buildGrant(host, check);
  assert.deepEqual(grant, {
    op: "grant", host_id: "host", if_revision: "v1", uid: 12003, scope: "orders",
    ttl_seconds: 3600, timeout_seconds: 30, rule: { kind: "check", program: "/usr/local/check" },
  });
  for (const kind of ["upload", "download"]) {
    const actual = buildGrant(host, { ...file, kind, account: "manual", uid: "12005", minutes: "1440", timeout: "3600" });
    assert.equal(actual.uid, 12005);
    assert.equal(actual.ttl_seconds, 86400);
    assert.deepEqual(actual.rule, {
      kind, [kind === "upload" ? "destination" : "source"]: file.path,
      bytes: 1073741824, sha256: "ab".repeat(32),
    });
  }
});

test("reject ambiguous scripts, invalid UIDs, scopes, timeouts and transfer approvals", () => {
  for (const patch of [
    { account: "" }, { account: "0" }, { account: "manual", uid: "4294967295" }, { account: "1e3" },
    { path: "/bin/echo bad" }, { path: "/bin/check;id" }, { path: "check" }, { path: "/bin/../check" },
    { scope: "a".repeat(65) }, { scope: "one/check" }, { minutes: "1441" }, { minutes: "1.1" }, { timeout: "301" },
  ]) assert.equal(typeof buildGrant(host, { ...check, ...patch }), "string");
  for (const patch of [
    { sha256: "AB" }, { sha256: "g".repeat(64) }, { bytes: "" }, { bytes: "1073741825" },
    { timeout: "3601" }, { path: "/srv/.zterminal-x.part" }, { path: "/root-file" },
    { path: "/srv/" + "文".repeat(86) }, { path: "/srv/a\u202eexe" },
  ]) assert.equal(typeof buildGrant(host, { ...file, kind: "upload", ...patch }), "string");
});
test("log grants fix a public diagnostic path and cap lines independently of file approval", () => {
  const logs = { ...check, kind: "read_logs", path: "/srv/public/app.log" };
  assert.deepEqual(buildGrant(host, logs).rule, { kind: "read_logs", source: logs.path, max_lines: 30 });
  for (const patch of [{ lines: "0" }, { lines: "101" }, { path: "/srv/.hidden/log.log" },
    { path: "/srv/conf" }, { path: "/srv/../app.log" }, { timeout: "301" }])
    assert.equal(typeof buildGrant(host, { ...logs, ...patch }), "string");
});
