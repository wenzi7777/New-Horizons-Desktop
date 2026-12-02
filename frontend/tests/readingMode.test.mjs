import assert from "node:assert/strict";
import test from "node:test";

import { readingModeOf, readingModeText } from "../src/lib/readingMode.ts";

// The same cases as NH Studio / Pocket's packages/host/test/readingMode.test.ts.
const expect = (actual) => ({ toBe: (v) => assert.equal(actual, v), toEqual: (v) => assert.deepEqual(actual, v) });
const describe = (_name, fn) => fn();
const it = (name, fn) => test(name, fn);

describe('readingModeOf', () => {
  it('takes the mode and Vref from the frame when it carries them', () => {
    expect(readingModeOf({ unit: 'uS', auto: true, vref_mv: 412, saturated_rows: 0 }, { range: { mode: 'raw' } })).toEqual({ mode: 'auto', unit: 'uS', vrefMv: 412, live: true, saturatedRows: 0 });
    expect(readingModeOf({ unit: 'uS', auto: false, vref_mv: 330, saturated_rows: 1 }, {}).mode).toBe('conductance');
    expect(readingModeOf({ unit: 'mV', auto: false, vref_mv: 330, saturated_rows: 0 }, {}).mode).toBe('raw');
  });
  it('falls back to the status', () => {
    expect(readingModeOf(null, { vref: { supported: true, mv: 500 }, range: { mode: 'conductance' } })).toEqual({ mode: 'conductance', unit: 'uS', vrefMv: 500, live: false, saturatedRows: null });
    expect(readingModeOf(null, { vref: { supported: true, mv: 330 }, range: { mode: 'virtual' } }).mode).toBe('raw');
    expect(readingModeOf(null, { vref: { supported: true, ok: false, mv: 0 }, range: { mode: 'auto' } }).vrefMv).toBe(null);
  });
  it('is ADC mV without a Vref on boards without the DAC', () => {
    expect(readingModeOf(undefined, { vref: { supported: false } })).toEqual({ mode: 'raw', unit: 'mV', vrefMv: null, live: false, saturatedRows: null });
    expect(readingModeOf(undefined, undefined).vrefMv).toBe(null);
  });
});

describe('readingModeText', () => {
  const text = (key) => ({ readingCard_raw: 'ADC mV', readingCard_conductance: 'G', readingCard_auto: 'G', readingCardVref: 'Vref {mv}', readingCardVrefManual: 'manual {mv}', readingCardVrefSmart: 'smart {mv}' })[key];
  it('names the mode and its Vref', () => {
    expect(readingModeText({ mode: 'auto', unit: 'uS', vrefMv: 411.6, live: true, saturatedRows: 0 }, text)).toBe('G · smart 412');
    expect(readingModeText({ mode: 'conductance', unit: 'uS', vrefMv: null, live: false, saturatedRows: null }, text)).toBe('G · manual --');
    expect(readingModeText({ mode: 'raw', unit: 'mV', vrefMv: 330, live: true, saturatedRows: 0 }, text)).toBe('ADC mV · Vref 330');
    expect(readingModeText({ mode: 'raw', unit: 'mV', vrefMv: null, live: false, saturatedRows: null }, text)).toBe('ADC mV');
  });
});
