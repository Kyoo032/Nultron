import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { scanFinanceTablePii } from "../finance/pii-scan";
import { maskPii, scanPii } from "./pii";
import { ID_PROVINCE_CODES } from "./pii-id";

function digits(count: number, min = 0): fc.Arbitrary<string> {
  return fc.array(fc.integer({ min, max: 9 }), { minLength: count, maxLength: count }).map((items) => items.join(""));
}

const nikArbitrary = fc
  .tuple(
    fc.constantFrom(...[...ID_PROVINCE_CODES]),
    fc.integer({ min: 1, max: 28 }),
    fc.integer({ min: 1, max: 12 }),
    fc.integer({ min: 1, max: 99 }),
    fc.integer({ min: 1, max: 99 }),
    fc.integer({ min: 0, max: 99 }),
    fc.integer({ min: 1, max: 9999 }).filter((serial) => serial % 1000 !== 0),
  )
  .map(
    ([province, day, month, regency, district, year, serial]) =>
      `${province}${String(regency).padStart(2, "0")}${String(district).padStart(2, "0")}${String(day).padStart(2, "0")}${String(month).padStart(2, "0")}${String(year).padStart(2, "0")}${String(serial).padStart(4, "0")}`,
  );

const groupedPhoneArbitrary = fc
  .tuple(digits(3, 1), digits(3), digits(3))
  .map(([first, second, third]) => `+62 ${first} ${second} ${third}`);

function luhnCheckDigit(prefixDigits: string): string {
  const sumWith = (digit: number): number =>
    [...`${prefixDigits}${digit}`]
      .reverse()
      .map((char, index) => {
        let value = Number(char);
        if (index % 2 === 1) {
          value *= 2;
          if (value > 9) value -= 9;
        }
        return value;
      })
      .reduce((total, value) => total + value, 0);
  for (let digit = 0; digit <= 9; digit += 1) {
    if (sumWith(digit) % 10 === 0) return String(digit);
  }
  throw new Error("luhn digit unreachable");
}

function groupedPan(prefix: string, length: number): fc.Arbitrary<string> {
  return digits(length - prefix.length - 1).map((middle) => {
    const pan = `${prefix}${middle}${luhnCheckDigit(`${prefix}${middle}`)}`;
    if (length === 15) {
      return `${pan.slice(0, 4)} ${pan.slice(4, 10)} ${pan.slice(10)}`;
    }
    return `${pan.slice(0, 4)} ${pan.slice(4, 8)} ${pan.slice(8, 12)} ${pan.slice(12)}`;
  });
}

const panArbitrary = fc.oneof(
  groupedPan("4", 16),
  fc.integer({ min: 51, max: 55 }).chain((prefix) => groupedPan(String(prefix), 16)),
  fc.constantFrom("34", "37").chain((prefix) => groupedPan(prefix, 15)),
);

const rupiahArbitrary = fc
  .integer({ min: 1_000, max: 999_999_999 })
  .map((value) => `Rp ${String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ".")}`);
const usdArbitrary = fc
  .integer({ min: 1_000, max: 999_999_999 })
  .map((value) => `$${String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ",")}.00`);

function expectMaskedOutsideAmountColumns(value: string): void {
  expect(scanPii(value).length).toBeGreaterThan(0);
  expect(maskPii(value)).not.toContain(value);
  const scan = scanFinanceTablePii({ rows: [["Item", "Notes"], ["Employee A", value]] });
  expect(scan.hits.length).toBeGreaterThan(0);
  expect(JSON.stringify(scan.redacted.slice(1))).not.toContain(value);
}

describe("finance/PII property invariants", () => {
  it("never lets generated NIKs survive masking or a non-amount finance column", () => {
    fc.assert(fc.property(nikArbitrary, expectMaskedOutsideAmountColumns), { numRuns: 40 });
  });

  it("never lets generated grouped +62 phones survive masking or a non-amount finance column", () => {
    fc.assert(fc.property(groupedPhoneArbitrary, expectMaskedOutsideAmountColumns), { numRuns: 40 });
  });

  it("never lets generated Luhn-valid Visa, Mastercard, or Amex PANs survive masking or a non-amount finance column", () => {
    fc.assert(fc.property(panArbitrary, expectMaskedOutsideAmountColumns), { numRuns: 40 });
  });

  it("keeps legitimate grouped Rupiah and USD figures unchanged in amount columns", () => {
    fc.assert(
      fc.property(fc.oneof(rupiahArbitrary, usdArbitrary), (amount) => {
        const scan = scanFinanceTablePii({ rows: [["Item", "Amount"], ["Revenue", amount]] });
        expect(scan.hits).toEqual([]);
        expect(scan.redacted).toEqual([["Item", "Amount"], ["Revenue", amount]]);
      }),
      { numRuns: 40 },
    );
  });

  it("keeps maskPii idempotent", () => {
    fc.assert(
      fc.property(fc.oneof(fc.string(), nikArbitrary, groupedPhoneArbitrary, panArbitrary), (input) => {
        expect(maskPii(maskPii(input))).toBe(maskPii(input));
      }),
      { numRuns: 60 },
    );
  });
});
