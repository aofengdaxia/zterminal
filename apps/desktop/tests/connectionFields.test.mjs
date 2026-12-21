import assert from "node:assert/strict";
import test from "node:test";
import {
  changeEngine,
  defaults,
  normalized,
  endpoint,
  parseAddress,
} from "../src/database/connectionFields.ts";

test("database form parses safe URLs, host ports, bracketed and bare IPv6, and leaves the SSH route intact", () => {
  const base = {
    ...defaults("mysql"),
    tls: false,
    tunnel: { host_id: "test", revision: "first" },
    user: "reader",
    environment: "production",
  };
  const pg = parseAddress(" jdbc:postgresql://alice@[2001:db8::a]:5454/metrics%2Deu ", base);
  assert.deepEqual(pg, {
    ...base,
    engine: "postgres",
    port: 5454,
    host: "2001:db8::a",
    user: "alice",
    database: "metrics-eu",
  });
  assert.equal(endpoint(pg), "alice@[2001:db8::a]:5454");
  assert.equal(parseAddress("mysql://db.test/report", pg).port, 3306);
  assert.deepEqual(parseAddress("db.test:3324", base), { ...base, host: "db.test", port: 3324 });
  assert.equal(parseAddress("::1", pg).host, "::1");
  assert.equal(parseAddress("plain-host", pg), undefined);
  assert.equal(normalized({ ...pg, host: " [::1] " }).host, "::1");
  assert.equal(normalized(base).database, "information_schema");
  assert.equal(normalized({ ...pg, database: "" }).database, "postgres");
  assert.equal(normalized(pg).name, "metrics-eu @ 2001:db8::a");
});

test("pasting a password, options, malformed authority or invalid port never echoes the text into the error", () => {
  const base = defaults("postgres");
  for (const value of [
    "mysql://user:private@db.test/app",
    "postgres://user%3aprivate@db.test/app",
    "postgres://u@private@host",
    "mysql://db.test/db?password=private",
    "mysql://db.test/db#private",
    "postgresql://db.test/db%2Fprivate",
    "mysql://db.test/%3Dprivate",
    "db.test:0",
    "db.test:65536",
    "[bad:ip]:3306",
    "db.test:123:",
    "u@host",
    "ssh://host:22/root",
    "postgres://host/private/extra",
    "mysql://host/%zz",
    "pg://private:42",
  ])
    assert.throws(
      () => parseAddress(value, base),
      (e) => typeof e === "string" && !e.includes("private"),
      value,
    );
});

test("changing engines preserves non-default values and only adjusts standard port, user and database", () => {
  const pg = changeEngine(defaults("mysql"), "postgres");
  assert.deepEqual(pg, defaults("postgres"));
  const custom = { ...pg, user: "readonly", database: "report", port: 5000 };
  assert.deepEqual(changeEngine(custom, "mysql"), { ...custom, engine: "mysql" });
  for (const p of [
    { user: " " },
    { user: "\x00" },
    { port: 1.2 },
    { port: 0 },
    { host: " -bad " },
    { host: "db:5432" },
    { database: "db=options" },
    { name: "过".repeat(86) },
  ])
    assert.throws(() => normalized({ ...pg, ...p }));
});
