import { aisShipType } from '@seapro/shared';
import type { Translate } from '../i18n';

export function vesselTypeName(code: number | null, t: Translate): string {
  const type = aisShipType(code);
  if (code === null || type.label === 'vessel.type.unknown') return t(type.label);

  let name = t(type.label);
  if (type.hazard) name = t('vessel.type.withHazard', { name, hazard: type.hazard });
  if (type.noDetails) name = t('vessel.type.noDetails', { name });
  return `${name} (AIS ${String(code).padStart(2, '0')})`;
}
