import test from 'node:test';
import assert from 'node:assert/strict';
import { calculateCommission, fromMinorUnits, toMinorUnits } from './money.js';

test('money conversion avoids binary floating point rounding errors', () => {
  assert.equal(toMinorUnits(0.1 + 0.2), 30);
  assert.equal(fromMinorUnits(toMinorUnits(1234.56)), 1234.56);
});

test('commission is rounded to the nearest minor unit and validates rates', () => {
  assert.equal(calculateCommission(10.05, 0.1), 1.01);
  assert.throws(() => calculateCommission(100, 1.1), RangeError);
  assert.throws(() => toMinorUnits(Number.NaN), TypeError);
});
