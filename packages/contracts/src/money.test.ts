import assert from "node:assert/strict";
import { test } from "node:test";

import { MAX_AMOUNT_MINOR, MoneyError, formatMinorUnits, toMinorUnits } from "./money.ts";

const fails = (amount: string, currency: string, code: string) =>
  assert.throws(() => toMinorUnits(amount, currency), (error) => error instanceof MoneyError && error.code === code, `${amount} ${currency}`);

test("decimal strings become exact minor units without float rounding", () => {
  assert.equal(toMinorUnits("19.95", "USD"), 1995);
  assert.equal(toMinorUnits("12.35", "USD"), 1235);
  assert.equal(toMinorUnits("0.29", "USD"), 29);
  assert.equal(toMinorUnits("1.1", "EUR"), 110);
  assert.equal(toMinorUnits(" 7 ", "GBP"), 700);
  assert.equal(toMinorUnits("1500", "JPY"), 1500);
  assert.equal(toMinorUnits("999999.99", "USD"), MAX_AMOUNT_MINOR);
});

test("zero, negative, malformed, over-precise, overflowing and unknown-currency amounts are rejected", () => {
  for (const amount of ["0", "0.00", "-1", "-0.01", "", ".5", "1.", "1e3", "12,35", "abc", "NaN", "Infinity"]) {
    fails(amount, "USD", "invalid_amount");
  }
  fails("19.955", "USD", "too_many_decimals");
  fails("1.5", "JPY", "too_many_decimals");
  fails("1000000.00", "USD", "out_of_range");
  fails("9999999999999", "USD", "invalid_amount");
  fails("10.00", "usd", "unsupported_currency");
  fails("10.00", "XXX", "unsupported_currency");
  fails("10.00", "__proto__", "unsupported_currency");
});

test("formatting is exact and round-trips", () => {
  assert.equal(formatMinorUnits(1995, "USD"), "$19.95");
  assert.equal(formatMinorUnits(5, "USD"), "$0.05");
  assert.equal(formatMinorUnits(123456789, "USD"), "$1,234,567.89");
  assert.equal(formatMinorUnits(1500, "JPY"), "¥1,500");
  assert.equal(formatMinorUnits(-250, "EUR"), "-€2.50");
  assert.equal(formatMinorUnits(1995, "CHF"), "19.95 CHF");
  assert.throws(() => formatMinorUnits(19.95, "USD"), MoneyError);
  for (const minor of [1, 99, 100, 1995, 2481, MAX_AMOUNT_MINOR]) {
    assert.equal(toMinorUnits(formatMinorUnits(minor, "USD").replace(/[$,]/g, ""), "USD"), minor);
  }
});
