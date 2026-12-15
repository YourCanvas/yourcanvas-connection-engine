import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { refusedAddress } from "../src/browser/filter.ts";
import { onInternet } from "../src/open/fetcher.ts";

const root = path.resolve(import.meta.dirname, "..");
const IN_MACHINE = "/app/node_modules/@yourcanvas/protocol/data/not-internet.txt";
const LIST = path.join(root, IN_MACHINE.slice("/app/".length));
const ranges = readFileSync(LIST, "utf8").split("\n").filter((l) => l.trim() && !l.startsWith("#")).map((l) => l.trim().split(/\s+/));

const BEFORE = {
  filter: ["127.0.0.1", "127.255.255.254", "0.0.0.1", "::1", "::", "10.0.0.1", "172.16.0.1", "172.31.255.254", "192.168.0.1",
    "100.64.0.1", "169.254.169.254", "fe80::1", "febf::1", "fc00::1", "fdff::1"],
  fetcher: ["0.0.0.0", "10.1.1.1", "100.127.255.254", "127.0.0.1", "169.254.1.1", "172.16.0.1", "192.0.0.1", "192.0.2.1",
    "192.88.99.1", "192.168.0.1", "198.18.0.1", "198.19.255.254", "198.51.100.1", "203.0.113.80", "224.0.0.1", "239.1.1.1",
    "255.255.255.255", "::", "::1", "fe80::1", "fc00::1", "ff02::1", "4000::1", "8000::1", "2001::1", "2001:1ff::1",
    "2001:db8::1", "2002:c0a8:101::1", "3fff::1", "64:ff9b::a00:1", "64:ff9b:1::1"],
  firewall: ["0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12", "192.0.0.0/24",
    "192.0.2.0/24", "192.88.99.0/24", "192.168.0.0/16", "198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24", "224.0.0.0/3"],
};

test("the address filter and the fetcher both refuse everything any of the three lists refused before", () => {
  for (const ip of [...BEFORE.filter, ...BEFORE.fetcher, ...BEFORE.firewall.map((r) => r.split("/")[0]!)]) {
    assert.equal(onInternet(ip, new Set()), false, `the fetcher asks ${ip}`);
    assert.equal(refusedAddress(ip), true, `the address filter lets a page reach ${ip}`);
  }
  for (const ip of ["93.184.215.14", "8.8.8.8", "2a00:1450:4001:80b::200e", "::ffff:8.8.8.8", "172.32.0.1", "11.0.0.0"]) {
    assert.equal(onInternet(ip, new Set()), true, ip);
    assert.equal(refusedAddress(ip), false, ip);
  }
});

test("the engine machine's firewall refuses exactly the list's IPv4 ranges, read from the same file", () => {
  const init = readFileSync(path.join(root, "vm/guest/init.sh"), "utf8");
  const line = /^NOT_INTERNET=.*$/m.exec(init)?.[0];
  const boot = readFileSync(path.join(root, "vm/boot/init.sh"), "utf8");
  assert.ok(boot.indexOf("mount -t virtiofs -o ro,nodev,nosuid engine /app") < boot.indexOf("exec /bin/sh"), "the engine's code is mounted read-only before init.sh runs from it");
  assert.ok(line?.includes(IN_MACHINE), "init.sh reads the protocol's list, in the engine's code mounted at /app");
  assert.match(init, /ip daddr \{ \$NOT_INTERNET \} reject with icmpx admin-prohibited/);
  assert.doesNotMatch(init.slice(init.indexOf("nft -f")), /\d+\.\d+\.\d+\.\d+\/\d+/, "no range of its own");
  const set = execFileSync("sh", ["-c", `${line!.replace(IN_MACHINE, LIST)}; printf %s "$NOT_INTERNET"`], { encoding: "utf8" });
  const v4 = ranges.map(([range]) => range!).filter((r) => !r.includes(":"));
  assert.equal(set, v4.join(", "));
  for (const range of BEFORE.firewall) assert.ok(v4.includes(range), range);
});

test("every line of the list is a range and one of two kinds", () => {
  assert.ok(ranges.length >= 20);
  for (const [range, kind, ...rest] of ranges) {
    assert.match(range!, /^[0-9a-f:.]+\/\d+$/, range);
    assert.ok(kind === "this-machine" || kind === "elsewhere", `${range} ${kind}`);
    assert.deepEqual(rest, []);
  }
});
