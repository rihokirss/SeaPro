export const TRAFFIC_TYPES = [
  'cargo', 'tanker', 'passenger', 'fishing', 'sailing', 'pleasure', 'fast',
  'towing', 'work', 'publicService', 'other', 'unknown',
] as const;
export type TrafficType = typeof TRAFFIC_TYPES[number];

interface ShipType {
  group: TrafficType;
  label: string;
  hazard?: string;
  noDetails?: boolean;
}

const unknown: ShipType = { group: 'unknown', label: 'vessel.type.unknown' };
const reserved: ShipType = { group: 'unknown', label: 'vessel.type.reserved' };
const regional: ShipType = { group: 'unknown', label: 'vessel.type.regional' };

// ITU-R M.1371-6, Annex 7, Table 51. The label describes the transmitted
// type. The group is SeaPro's display category, shared with archive aggregation.
const types: Record<number, ShipType> = {
  0: { group: 'unknown', label: 'vessel.type.unavailable' },
  1: { group: 'work', label: 'vessel.type.research' },
  2: { group: 'work', label: 'vessel.type.training' },
  3: { group: 'publicService', label: 'vessel.type.government' },
  4: { group: 'work', label: 'vessel.type.icebreaker' },
  5: { group: 'work', label: 'vessel.type.buoyTender' },
  6: { group: 'work', label: 'vessel.type.cableLayer' },
  7: { group: 'work', label: 'vessel.type.pipeLayer' },
  9: { group: 'work', label: 'vessel.type.specialPurpose', noDetails: true },
  11: { group: 'work', label: 'vessel.type.fpso' },
  12: { group: 'fishing', label: 'vessel.type.fishFactory' },
  13: { group: 'work', label: 'vessel.type.fishFarmSupport' },
  14: { group: 'work', label: 'vessel.type.offshoreSupport' },
  17: { group: 'work', label: 'vessel.type.construction' },
  18: { group: 'work', label: 'vessel.type.crewBoat' },
  19: { group: 'work', label: 'vessel.type.support', noDetails: true },
  30: { group: 'fishing', label: 'key.vessel.fishing' },
  31: { group: 'towing', label: 'vessel.type.towing' },
  32: { group: 'towing', label: 'vessel.type.towingLarge' },
  33: { group: 'work', label: 'vessel.type.dredging' },
  34: { group: 'work', label: 'vessel.type.diving' },
  35: { group: 'publicService', label: 'vessel.type.military' },
  36: { group: 'sailing', label: 'key.vessel.sailing' },
  37: { group: 'pleasure', label: 'vessel.type.pleasureMotor' },
  38: { group: 'fishing', label: 'vessel.type.trawler' },
  39: { group: 'publicService', label: 'vessel.type.patrol' },
  45: { group: 'fast', label: 'vessel.type.passengerHsc' },
  46: { group: 'fast', label: 'vessel.type.roRoHsc' },
  50: { group: 'work', label: 'vessel.type.pilot' },
  51: { group: 'publicService', label: 'vessel.type.sar' },
  52: { group: 'towing', label: 'vessel.type.tug' },
  53: { group: 'work', label: 'vessel.type.portTender' },
  54: { group: 'publicService', label: 'vessel.type.antiPollution' },
  55: { group: 'publicService', label: 'vessel.type.lawEnforcement' },
  56: { group: 'unknown', label: 'vessel.type.local1' },
  57: { group: 'unknown', label: 'vessel.type.local2' },
  58: { group: 'publicService', label: 'vessel.type.medical' },
  59: { group: 'other', label: 'vessel.type.nonBelligerent' },
  65: { group: 'passenger', label: 'vessel.type.cruise' },
  66: { group: 'passenger', label: 'vessel.type.ferry' },
  67: { group: 'passenger', label: 'vessel.type.excursion' },
  75: { group: 'cargo', label: 'vessel.type.bulk' },
  76: { group: 'cargo', label: 'vessel.type.container' },
  77: { group: 'cargo', label: 'vessel.type.roRo' },
  78: { group: 'cargo', label: 'vessel.type.landing' },
  85: { group: 'tanker', label: 'vessel.type.nonHazardousTanker' },
  86: { group: 'tanker', label: 'vessel.type.tankBarge' },
};

// These six families share the same four IMO hazard/pollutant suffixes
// and suffix 9 for unspecified details. Other suffixes vary by family.
const families: readonly [number, TrafficType, string][] = [
  [20, 'fast', 'vessel.type.wig'], [40, 'fast', 'key.vessel.fast'],
  [60, 'passenger', 'key.vessel.passenger'], [70, 'cargo', 'key.vessel.cargo'],
  [80, 'tanker', 'key.vessel.tanker'], [90, 'other', 'key.vessel.other'],
];
for (const [base, group, label] of families) {
  types[base] = { group, label };
  for (const [index, hazard] of ['X', 'Y', 'Z', 'OS'].entries()) {
    types[base + index + 1] = { group, label, hazard };
  }
  types[base + 9] = { group, label, noDetails: true };
}

export function aisShipType(code?: number | null): ShipType {
  if (code == null || !Number.isInteger(code) || code < 0 || code > 255) return unknown;
  if (code >= 100 && code <= 199) return regional;
  return types[code] ?? reserved;
}

export function trafficType(code?: number): TrafficType {
  return aisShipType(code).group;
}
