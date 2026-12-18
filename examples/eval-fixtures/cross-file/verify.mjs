import assert from "node:assert/strict";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import checks from "./checks.json" with { type: "json" };

// Cross the process boundary with a fixed status, never a candidate's exception or source.
async function check(name, run) {
  try {
    return await run();
  } catch {
    console.error(`Failed core check: ${name}`);
    process.exit(checks[name] ?? 1);
  }
}

// A module may exit while being imported. A normal exit counts only after
// every check has run, including the checks after both imports.
let complete = false;
process.once("exit", (code) => {
  if (!complete && code === 0) process.exitCode = checks["verifier.incomplete"];
});

const load = (file) => import(pathToFileURL(join(process.argv[2], "src", file)));
const { parseMoney, formatMoney } = await check("money.load", () => load("money.mjs"));
await check("money.exports", () => {
  assert.equal(typeof parseMoney, "function");
  assert.equal(typeof formatMoney, "function");
});
await check("parse.valid", () => {
  assert.equal(parseMoney("0"), 0);
  assert.equal(parseMoney(" 12.34 "), 1234);
  assert.equal(parseMoney("1.2"), 120);
  assert.equal(parseMoney("001.01"), 101);
  assert.equal(parseMoney("\t42\n"), 4200);
});
await check("parse.fraction", () => {
  assert.equal(parseMoney("0.29"), 29);
  assert.equal(parseMoney("0.01"), 1);
});
await check("parse.invalid", () => {
  for (const value of ["-1", "1.234", "1e2", "bad", "2x", "", " ", ".", 1, null])
    assert.throws(() => parseMoney(value));
});

// Adjacent safe cent amounts can collapse to the same floating-point dollar value.
const max = Number.MAX_SAFE_INTEGER;
await check("parse.precision", () => {
  assert.equal(parseMoney("90071992547409.90"), max - 1);
  assert.equal(parseMoney("90071992547409.91"), max);
});
await check("parse.unsafe", () => {
  for (const text of ["90071992547409.92", "9007199254740992"])
    assert.throws(() => parseMoney(text));
});
await check("format.decimal", () => {
  assert.equal(formatMoney(0), "0.00");
  assert.equal(formatMoney(1), "0.01");
  assert.equal(formatMoney(1234), "12.34");
});
await check("format.invalid", () => {
  for (const value of [-1, 1.5, NaN, Infinity, "100", max + 1])
    assert.throws(() => formatMoney(value));
});
await check("format.precision", () => {
  assert.equal(formatMoney(max - 1), "90071992547409.90");
  assert.equal(formatMoney(max), "90071992547409.91");
});

const { invoiceTotal } = await check("invoice.load", () => load("invoice.mjs"));
await check("invoice.export", () => assert.equal(typeof invoiceTotal, "function"));
const total = (...prices) => invoiceTotal(prices.map((price) => ({ price })));
await check("invoice.empty", () => assert.equal(total(), "0.00"));
await check("invoice.total", () => {
  assert.equal(total("0.10", "0.20", "1.05"), "1.35");
  assert.equal(total("0.29"), "0.29");
  assert.equal(total(" 0002.9 ", "3", "0.10"), "6.00");
});
await check("invoice.precision", () => {
  // A redundant multiply/divide by 100 changes this sum by one cent.
  assert.equal(total("90071992547409.89", "0.01"), "90071992547409.90");
  assert.equal(total("0.01", "90071992547409.90"), "90071992547409.91");
});
await check("invoice.invalid", () => assert.throws(() => total("1.00", "2x")));
await check("invoice.overflow", () =>
  assert.throws(() => total("90071992547409.91", "0.01")),
);
complete = true;
