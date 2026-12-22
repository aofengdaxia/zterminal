import assert from "node:assert/strict";
import test from "node:test";
import { parseSshAddress, targetConflicts, targetLabel } from "../src/sshAddress.ts";

test("paste splits SSH target without silently changing the destination", () => {
  for (const [value, expected] of [
    [" dev.example.net ", {address:"dev.example.net"}],
    ["192.0.2.6:2222", {address:"192.0.2.6", port:2222}],
    ["admin@test", {address:"test", login:"admin"}],
    ["ssh://admin@[2001:db8::2]:2233", {address:"2001:db8::2", port:2233, login:"admin"}],
    ["2001:db8::2:22", {address:"2001:db8::2:22"}],
    ["[::1]", {address:"::1"}],
  ]) assert.deepEqual(parseSshAddress(value), expected);
  for (const value of ["ssh://name:pass@test", "https://test", "a:b@c", "user%40@test", "root@@host", "host/a",
    "host:65536", "host:0", "a:b", "host:1e2", "[::1]:", "[example.org]", "bad::ipv6::", "user@host\nfoo",
    "0.1.999.0", "127.1", "010.20.30.40", "name..net"]) assert.equal(parseSshAddress(value), undefined, value);
  const current = {address:"host", login:"dev", port:2020};
  assert.equal(targetConflicts(current, {address:"example.org"}), false);
  assert.equal(targetConflicts(current, {address:"host", login:"prod"}), true);
  assert.equal(targetConflicts(current, {address:"host", port:22}), true);
  assert.equal(targetConflicts({...current, port:22}, {address:"host", port:2020}), false);
  assert.equal(targetLabel({...current, address:"::1"}), "dev@[::1]:2020");
});
