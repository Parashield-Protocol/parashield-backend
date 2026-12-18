/**
 * #473 — canonical oracle key formats, shared by the format-validation
 * middleware and anything else that needs to recognize a well-formed key.
 *
 * These mirror exactly what OracleService ever writes (see fetchRainfallReading,
 * fetchTemperatureReading, fetchFlightDelayReading in oracle.service.ts):
 *   rainfall:<lat>,<lng>:YYYY-MM
 *   temperature:<lat>,<lng>:YYYY-MM
 *   flight:<FLIGHT_CODE>:YYYY-MM-DD
 *
 * (policy.service.ts's validateOracleKey enforces the same rainfall/flight
 * shapes independently, scoped to the buy-policy flow; this module covers
 * the oracle read/fetch endpoints, including temperature which isn't yet a
 * purchasable product category.)
 */
const RAINFALL_OR_TEMPERATURE_KEY_RE =
  /^(?:rainfall|temperature):(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?):20\d{2}-(?:0[1-9]|1[0-2])$/;
const FLIGHT_KEY_RE = /^flight:[A-Z0-9]+:20\d{2}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/;

/** Maximum oracle key length to prevent DB bloat and oversized-key DoS (#726). */
export const MAX_ORACLE_KEY_LENGTH = 128;

/**
 * Range-checks the lat/lng embedded in a rainfall/temperature key in addition
 * to the format regex, which only checks that they're signed decimals — same
 * reasoning as IsValidOracleKeyCoordinates in
 * src/policy/dto/oracle-key-coordinates.validator.ts.
 *
 * Also normalizes -0.0 to 0.0 to prevent duplicate keys for the same location
 * (#XXX — negative zero issue).
 */
export function isValidOracleKeyFormat(key: string): boolean {
  // Reject oversized keys before regex matching (#726).
  if (typeof key !== 'string' || key.length > MAX_ORACLE_KEY_LENGTH) {
    return false;
  }
  const coordMatch = RAINFALL_OR_TEMPERATURE_KEY_RE.exec(key);
  if (coordMatch) {
    let lat = parseFloat(coordMatch[1]);
    let lng = parseFloat(coordMatch[2]);
    
    // Normalize -0.0 to 0.0 to prevent duplicate keys for the same location.
    // While -0.0 === 0.0 in JS, the string forms differ, causing distinct keys.
    if (lat === 0) lat = 0;
    if (lng === 0) lng = 0;
    
    return lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180;
  }
  const flightMatch = FLIGHT_KEY_RE.exec(key);
  if (!flightMatch) {
    return false;
  }
  // #1055 — the regex only checks digit shape, so it still accepts
  // calendar-invalid dates like 2026-02-30 or 2026-04-31. Reject those.
  const [year, month, day] = key.split(':')[2].split('-').map(Number);
  return isValidCalendarDate(year, month, day);
}

const DAYS_IN_MONTH = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  const isLeapYear = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const maxDay = month === 2 && !isLeapYear ? 28 : DAYS_IN_MONTH[month - 1];
  return day <= maxDay;
}

export const ORACLE_KEY_FORMAT_DESCRIPTION =
  'rainfall:<lat>,<lng>:YYYY-MM, temperature:<lat>,<lng>:YYYY-MM, or flight:<code>:YYYY-MM-DD';
