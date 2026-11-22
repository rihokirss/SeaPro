import { describe, expect, it } from 'vitest';
import { aisShipType, trafficType, TRAFFIC_TYPES } from '@seapro/shared';
import { makeTranslate } from '../i18n';
import et from '../i18n/et.json';
import en from '../i18n/en.json';
import fi from '../i18n/fi.json';
import { vesselTypeName } from './vesselTypeName';

describe('AIS ship types (ITU-R M.1371-6, Table 51)', () => {
  const reservedCodes = new Set([8, 10, 15, 16, 25, 26, 27, 28, 47, 48, 68, 87, 88, 95, 96, 97, 98]);

  it('distinguishes every assigned type from unused and regional codes', () => {
    for (let code = 1; code <= 255; code++) {
      const { label } = aisShipType(code);
      expect(label === 'vessel.type.reserved', String(code)).toBe(reservedCodes.has(code) || code >= 200);
      expect(label === 'vessel.type.regional', String(code)).toBe(code >= 100 && code <= 199);
      expect(label).not.toBe('vessel.type.unknown');
    }
    expect(aisShipType(0).label).toBe('vessel.type.unavailable');
    expect(aisShipType(null).label).toBe('vessel.type.unknown');
    expect(aisShipType(256).label).toBe('vessel.type.unknown');
  });

  for (const [lang, dict] of Object.entries({ et, en, fi })) {
    it(`renders the label and original code in ${lang} for every AIS byte`, () => {
      const t = makeTranslate(lang as 'en' | 'fi' | 'et');
      for (const group of TRAFFIC_TYPES) expect(dict).toHaveProperty(['key.vessel.' + group]);
      for (let code = 0; code <= 255; code++) {
        const type = aisShipType(code);
        expect(dict).toHaveProperty([type.label]);
        const name = vesselTypeName(code, t);
        expect(name).toContain(t(type.label));
        expect(name).toContain(`(AIS ${String(code).padStart(2, '0')})`);
        expect(name).not.toMatch(/vessel\.|[{}]/);
      }
      expect(vesselTypeName(null, t)).toBe(t('vessel.type.unknown'));
    });
  }

  it('preserves the family and qualifier across all six families', () => {
    for (const base of [20, 40, 60, 70, 80, 90]) {
      const family = aisShipType(base);
      for (const [index, hazard] of ['X', 'Y', 'Z', 'OS'].entries()) {
        expect(aisShipType(base + index + 1)).toEqual({ ...family, hazard });
      }
      expect(aisShipType(base + 9)).toEqual({ ...family, noDetails: true });
    }
    expect(vesselTypeName(71, makeTranslate('et'))).toContain('saastekategooria X');
    expect(vesselTypeName(79, makeTranslate('fi'))).toContain('ei lisätietoja');
  });

  it('groups specific types consistently for vessels and archived tracks', () => {
    expect(trafficType(4)).toBe('work');
    expect(trafficType(38)).toBe('fishing');
    expect(trafficType(39)).toBe('publicService');
    expect(trafficType(52)).toBe('towing');
    expect(trafficType(66)).toBe('passenger');
    expect(trafficType(76)).toBe('cargo');
    expect(trafficType(86)).toBe('tanker');
    expect(trafficType(90)).toBe('other');
    expect(trafficType(95)).toBe('unknown');
  });
});
