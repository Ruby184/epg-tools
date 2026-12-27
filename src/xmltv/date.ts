function pad(value: number, width = 2): string {
  return String(value).padStart(width, '0');
}

/**
 * Symbol key under which the source UTC offset (in minutes) is stashed on a
 * Date. A JS `Date` is a bare UTC instant with no timezone slot, so
 * {@link parseXmltvDate} preserves the original `±HHMM` offset here and
 * {@link formatXmltvDate} reads it back to re-emit the same offset instead of
 * always normalizing to `+0000`. A Symbol key never appears in `for...in`,
 * `Object.keys`, or `JSON.stringify`, so it never leaks into the data model.
 */
export const XMLTV_OFFSET: unique symbol = Symbol('xmltvOffset');

/**
 * Symbol key under which the source precision — the number of significant
 * digits present (`4`=year, `6`=month, `8`=day, `10`=hour, `12`=minute,
 * `14`=second) — is stashed. Truncated XMLTV datetimes fill the missing
 * fields with defaults; this remembers how precise the source actually was so
 * {@link formatXmltvDate} re-emits the same shape (e.g. `20260807`, not
 * `20260807000000`). Only stored when less than full second precision.
 */
export const XMLTV_PRECISION: unique symbol = Symbol('xmltvPrecision');

/** A `Date` that may carry a preserved XMLTV source offset (minutes). */
export interface WithXmltvOffset {
  [XMLTV_OFFSET]?: number;
}

/** A `Date` that may carry a preserved XMLTV source precision (digit count). */
export interface WithXmltvPrecision {
  [XMLTV_PRECISION]?: number;
}

/**
 * A `Date` that may carry the XMLTV source offset and precision flags. The
 * flags are optional, so a plain `Date` is assignable to (and from) this type;
 * it just documents that {@link getXmltvOffset} / {@link getXmltvPrecision} are
 * meaningful on the value.
 */
export type XmltvDate = Date & WithXmltvOffset & WithXmltvPrecision;

/**
 * The source UTC offset in minutes for a Date (e.g. `120` for `+0200`, `-300`
 * for `-0500`), defaulting to `0` (UTC) when none is preserved. A zero offset
 * is UTC — the same wall clock a missing offset or an explicit `+0000`/`GMT`/
 * `UTC`/`UT`/`Z` denotes — so all of those report `0` and only a *non-UTC*
 * wall clock is actually stored. See {@link parseXmltvDate}.
 */
export function getXmltvOffset(date: Date): number {
  return (date as WithXmltvOffset)[XMLTV_OFFSET] ?? 0;
}

/**
 * Preserve a source UTC offset (in minutes) on a Date so {@link formatXmltvDate}
 * re-emits it. The Date's instant is unchanged — the offset is purely the
 * wall-clock timezone the value should be rendered in. Returns the same Date.
 *
 * A zero offset is UTC, the default: it formats identically to no offset, so
 * rather than store it, any previously preserved offset is cleared. This keeps
 * a symbol write off the parser's hot path (most datetimes are `+0000`) while
 * {@link getXmltvOffset} still reports `0` for every UTC date.
 */
export function setXmltvOffset(date: Date, offsetMinutes: number): Date & WithXmltvOffset {
  if (offsetMinutes === 0) {
    delete (date as WithXmltvOffset)[XMLTV_OFFSET];
  } else {
    (date as WithXmltvOffset)[XMLTV_OFFSET] = offsetMinutes;
  }

  return date;
}

/**
 * {@link setXmltvOffset}, keeping a zero offset rather than clearing it — for a
 * date whose zone was named, which a builder must tell from a bare instant
 * (see {@link isBareInstant}). It formats the same either way.
 */
export function keepXmltvOffset(date: Date, offsetMinutes: number): Date & WithXmltvOffset {
  (date as WithXmltvOffset)[XMLTV_OFFSET] = offsetMinutes;

  return date;
}

/**
 * The source precision as a digit count (`4`/`6`/`8`/`10`/`12`/`14`); defaults
 * to `14` (full second precision) when nothing was stored. See
 * {@link XMLTV_PRECISION}.
 */
export function getXmltvPrecision(date: Date): number {
  return (date as WithXmltvPrecision)[XMLTV_PRECISION] ?? 14;
}

/**
 * Preserve a source precision (digit count) on a Date so {@link formatXmltvDate}
 * emits only that many fields. Returns the same Date.
 */
export function setXmltvPrecision(date: Date, digits: number): Date & WithXmltvPrecision {
  (date as WithXmltvPrecision)[XMLTV_PRECISION] = digits;
  return date;
}

/**
 * A datetime accepted by {@link xmltvDate} and the builder: a `Date` (any
 * preserved offset/precision flags are carried over), an XMLTV datetime string
 * (see {@link parseXmltvDate}), or a **unix timestamp in seconds** (the
 * canonical unix epoch; pass milliseconds via `new Date(ms)`).
 */
export type DateInput = Date | string | number;

/** Offset/precision flags to preserve on a Date, applied by {@link xmltvDate}. */
export interface XmltvDateOptions {
  /** Source UTC offset in minutes (e.g. `120` for `+0200`). See {@link setXmltvOffset}. */
  offset?: number;
  /** Source precision as a digit count (`4`/`6`/`8`/`10`/`12`/`14`). See {@link setXmltvPrecision}. */
  precision?: number;
}

/**
 * A number that is a calendar date rather than a count of seconds.
 *
 * Four, six or eight digits — `2025`, `202503`, `20250102` — which are the
 * XMLTV date forms coarser than an hour, and the ones a source hands over as
 * numbers. Ten digits and up stay timestamps, where a real one begins.
 */
const CALENDAR = /^(?:\d{4}|\d{6}|\d{8})$/;

/**
 * Whether a date input names an instant and nothing about how to write it: a
 * `Date` with no offset preserved, or a unix timestamp. Not a string, and not a
 * calendar-date number, which say what they say.
 *
 * A date whose zone was named — {@link zonedXmltvDate}, {@link setXmltvZone} —
 * keeps even a zero offset, so London in winter is not bare. One parsed from a
 * `+0000` string is: the parser leaves UTC unmarked, which is most of what it
 * reads, so a source's string is better handed on as the string.
 */
export function isBareInstant(value: DateInput): boolean {
  return value instanceof Date
    ? (value as WithXmltvOffset)[XMLTV_OFFSET] === undefined
    : typeof value === 'number' && !CALENDAR.test(String(value));
}

/**
 * Create a Date carrying XMLTV {@link XMLTV_OFFSET offset} and
 * {@link XMLTV_PRECISION precision} flags in one call — the convenience
 * alternative to `new Date()` followed by {@link setXmltvOffset} /
 * {@link setXmltvPrecision}. `value` is coerced per {@link DateInput}; any
 * flags already on a `Date` value (or parsed from a string) are preserved
 * unless overridden by `options`.
 *
 * A number is a unix timestamp in seconds, **except** at four, six or eight
 * digits: `2025` is the year, as `'2025'` is. That is what a source means when
 * its JSON says `{ year: 2025 }`, and no source means half past midnight on
 * the 1st of January 1970.
 */
export function xmltvDate(value: DateInput, options: XmltvDateOptions = {}): XmltvDate {
  let date: Date;

  if (value instanceof Date) {
    date = new Date(value.getTime());

    // Kept as it was, a zero included: a copy of a date whose zone was named
    // is still one.
    const offset = (value as WithXmltvOffset)[XMLTV_OFFSET];
    if (offset !== undefined) keepXmltvOffset(date, offset);

    const precision = (value as WithXmltvPrecision)[XMLTV_PRECISION];
    if (precision !== undefined) setXmltvPrecision(date, precision);
  } else if (typeof value === 'number' && CALENDAR.test(String(value))) {
    // A year, a year-month or a year-month-day, written as a number because
    // that is how JSON hands one over. `2025` means what `'2025'` means, which
    // is the only reading anybody intends: as a unix timestamp it would be
    // half past midnight on the 1st of January 1970, and the widest of these
    // three — `99999999` — is still March 1973. Nothing real is in that range,
    // so nothing real is being taken away.
    date = parseXmltvDate(String(value));
  } else if (typeof value === 'number') {
    date = new Date(value * 1000);
  } else {
    date = parseXmltvDate(value);
  }

  // A NaN/non-finite number, or an already-invalid Date, yields `Invalid Date`.
  // (A string can't reach here invalid — parseXmltvDate throws XmltvDateError.)
  if (Number.isNaN(date.getTime())) {
    throw new TypeError(
      typeof value === 'number'
        ? `Invalid date value: ${value} is not a finite unix timestamp (seconds)`
        : 'Invalid date value: received an Invalid Date',
    );
  }

  if (options.offset !== undefined) setXmltvOffset(date, options.offset);
  if (options.precision !== undefined) setXmltvPrecision(date, options.precision);

  return date;
}

function digitsOf(date: Date): string {
  return (
    `${pad(date.getUTCFullYear(), 4)}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}` +
    `${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}`
  );
}

/** Options for {@link formatXmltvDate}. */
export interface FormatXmltvDateOptions {
  /**
   * Emit the trailing `±HHMM` offset. Default `true`. Set `false` for
   * offset-free elements like a programme's production `<date>`, which is a
   * bare `YYYY`/`YYYYMMDD` with no timezone.
   */
  offset?: boolean;
}

/** `'00'` to `'99'`: a two-digit field is a lookup, not a `padStart`. */
const TWO = Array.from({ length: 100 }, (_, n) => (n < 10 ? '0' : '') + n);

/**
 * A two-digit field from the table — or padded, for one that is no whole number
 * below 100, as an offset set by hand can make it.
 */
function two(value: number): string {
  return TWO[value] ?? pad(value);
}

const DAY_MS = 86_400_000;
/** The wall-clock times {@link formatXmltvDate}'s arithmetic is exact for: years 1000 to 9999. */
const FIRST_FAST = Date.UTC(1000, 0, 1);
const PAST_FAST = Date.UTC(10000, 0, 1);

/** How many days {@link DAY_DIGITS} keeps. */
const DAYS_KEPT = 4096;

/**
 * Each day's `YYYYMMDD`, by the day counted from 1970-01-01: a guide's
 * thousands of dates fall on a handful of days, and the calendar is most of
 * what writing one costs. Once full, the oldest makes room — as a `Map` hands
 * it over first.
 */
const DAY_DIGITS = new Map<number, string>();

function digitsOfDay(day: number): string {
  let digits = DAY_DIGITS.get(day);

  if (digits === undefined) {
    digits = calendarDigits(day);

    if (DAY_DIGITS.size >= DAYS_KEPT) {
      DAY_DIGITS.delete(DAY_DIGITS.keys().next().value!);
    }

    DAY_DIGITS.set(day, digits);
  }

  return digits;
}

/** Days from 1970-01-01 to a civil date: Howard Hinnant's days-from-civil, {@link calendarDigits} the other way. */
function daysFromCivil(year: number, month: number, day: number): number {
  const shiftedYear = month <= 2 ? year - 1 : year;
  const era = Math.floor(shiftedYear / 400);
  const yearOfEra = shiftedYear - era * 400;
  const dayOfYear = Math.floor((153 * (month > 2 ? month - 3 : month + 9) + 2) / 5) + day - 1;
  const dayOfEra =
    yearOfEra * 365 + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100) + dayOfYear;

  return era * 146_097 + dayOfEra - 719_468;
}

/** `YYYYMMDD` of a day counted from 1970-01-01: Howard Hinnant's days-to-civil. */
function calendarDigits(days: number): string {
  const shifted = days + 719_468;
  const era = Math.floor(shifted / 146_097);
  const dayOfEra = shifted - era * 146_097;
  const yearOfEra = Math.floor(
    (dayOfEra -
      Math.floor(dayOfEra / 1460) +
      Math.floor(dayOfEra / 36_524) -
      Math.floor(dayOfEra / 146_096)) /
      365,
  );
  const dayOfYear =
    dayOfEra - (365 * yearOfEra + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100));
  const monthIndex = Math.floor((5 * dayOfYear + 2) / 153);
  const dayOfMonth = dayOfYear - Math.floor((153 * monthIndex + 2) / 5) + 1;
  const month = monthIndex < 10 ? monthIndex + 3 : monthIndex - 9;
  const year = yearOfEra + era * 400 + (month <= 2 ? 1 : 0);

  return String(year) + TWO[month]! + TWO[dayOfMonth]!;
}

/**
 * Format a Date as an XMLTV datetime `YYYYMMDDHHMMSS ±HHMM`, honoring any
 * offset (see {@link setXmltvOffset}) and precision (see
 * {@link setXmltvPrecision}) preserved on it. Wall-clock fields render in the
 * preserved timezone, truncated to the preserved precision; a Date with no
 * preserved offset renders as UTC (`+0000`) at full precision. Pass
 * `{ offset: false }` to omit the offset suffix entirely.
 */
export function formatXmltvDate(date: Date, options?: FormatXmltvDateOptions): string {
  // The raw offset, not getXmltvOffset's, which says 0 for a UTC date: one with
  // none preserved is written `+0000`.
  const offset = (date as WithXmltvOffset)[XMLTV_OFFSET];
  const precision = getXmltvPrecision(date);
  const digits = digitsAt(offset === undefined ? date.getTime() : date.getTime() + offset * 60_000);
  const stamp = precision < 14 ? digits.slice(0, precision) : digits;

  if (options?.offset === false) {
    return stamp;
  }

  if (offset === undefined) {
    return `${stamp} +0000`;
  }

  const abs = Math.abs(offset);

  return `${stamp} ${offset < 0 ? '-' : '+'}${two((abs / 60) | 0)}${two(abs % 60)}`;
}

/**
 * `YYYYMMDDhhmmss` of a wall-clock time: worked out for a whole millisecond of
 * the years 1000 to 9999, and read off a `Date` for anything else — an Invalid
 * Date among them — as it always was.
 */
function digitsAt(wall: number): string {
  if (!(Number.isInteger(wall) && wall >= FIRST_FAST && wall < PAST_FAST)) {
    return digitsOf(new Date(wall));
  }

  const day = Math.floor(wall / DAY_MS);
  const seconds = Math.floor((wall - day * DAY_MS) / 1000);
  const minutes = (seconds / 60) | 0;

  return (
    digitsOfDay(day) + TWO[(minutes / 60) | 0]! + TWO[minutes % 60]! + TWO[seconds - minutes * 60]!
  );
}

const ZERO = '0'.charCodeAt(0);
const NINE = '9'.charCodeAt(0);
const PLUS = '+'.charCodeAt(0);
const MINUS = '-'.charCodeAt(0);
const SPACE = ' '.charCodeAt(0);
const TAB = '\t'.charCodeAt(0);
const LF = '\n'.charCodeAt(0);
const CR = '\r'.charCodeAt(0);

function isSpace(code: number): boolean {
  return code === SPACE || code === TAB || code === LF || code === CR;
}

/** Named timezones that are unambiguously UTC (`+0000`); always resolved. */
const UTC_ZONES = new Set(['UTC', 'GMT', 'UT', 'Z']);

/**
 * What a named timezone is worth: a fixed offset in minutes, or a function
 * working one out from the moment it is asked about.
 *
 * The fixed form is right for an abbreviation that names one offset and only
 * one — `CEST` is always `+0200`. It is wrong for the ones that name a *place*,
 * which is most of what sources actually write: a guide stamped `CET` in July
 * means `+0200`, and the same guide in January means `+0100`. Hence the
 * function, which is handed the wall-clock time the digits spell out — as though
 * they were UTC, since what they are in is the very thing being asked — and
 * answers with the offset that applies to it.
 *
 * `xmltvZone` from `epg-tools/xmltv` builds one of these from an IANA zone
 * name, which is the answer for nearly every real case:
 *
 * ```ts
 * parseXmltvDate('20260717200000 CET', { CET: xmltvZone('Europe/Bratislava') });
 * ```
 */
export type XmltvTimezoneOffset = number | ((wall: Date) => number);

/**
 * A map from a named timezone abbreviation to what it resolves to, e.g.
 * `{ BST: 60, CEST: 120, CET: xmltvZone('Europe/Prague') }`. Keys must be
 * UPPERCASE — the abbreviation in the value is uppercased before lookup. Passed
 * to {@link parseXmltvDate} (and via `timezones` in the parse options) to
 * resolve the named zones the DTD allows but that have no single correct offset.
 */
export type XmltvTimezoneOffsets = Record<string, XmltvTimezoneOffset>;

function digits(value: string, from: number, to: number): number {
  let out = 0;

  for (let i = from; i < to; i++) {
    out = out * 10 + (value.charCodeAt(i) - ZERO);
  }

  return out;
}

/** Days per month (index 0 = January); February handled via {@link isLeapYear}. */
const MONTH_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

/**
 * How long a month is, February's leap day included.
 *
 * Exported for the zone helper next door, which validates the same fields for
 * the same reason: `Date.UTC` rolls anything out of range into a different,
 * valid-looking instant rather than saying so. Not part of the package's API —
 * `xmltv/main.ts` does not re-export it.
 */
export function daysInMonth(year: number, month: number): number {
  return month === 2 && isLeapYear(year) ? 29 : MONTH_DAYS[month - 1]!;
}

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

/**
 * Thrown by {@link parseXmltvDate} for an invalid XMLTV datetime. Carries a
 * human-readable {@link reason} and the 0-based {@link index} in the input the
 * problem is anchored to, so callers (and parse warnings) can report *what* is
 * wrong and *where* without re-inspecting the value. Extends `TypeError`.
 */
export class XmltvDateError extends TypeError {
  /** The offending input string. */
  readonly value: string;
  /** Human-readable reason the value is invalid. */
  readonly reason: string;
  /** 0-based index in {@link value} the reason is anchored to. */
  readonly index: number;

  constructor(value: string, reason: string, index: number) {
    super(`Invalid XMLTV date "${value}": ${reason} (at index ${index})`);
    this.name = 'XmltvDateError';
    this.value = value;
    this.reason = reason;
    this.index = index;
  }
}

/**
 * Parse an XMLTV datetime (`YYYYMMDDHHMMSS ±HHMM`). Truncated forms
 * (`YYYYMMDDHHMM`, `YYYYMMDD`, ...) are accepted; a missing offset means
 * UTC. Charcode-based — this runs at least twice per programme, and a
 * regex here is measurable on large guides. Throws {@link XmltvDateError}
 * (a `TypeError`) with a reason and index on invalid input.
 *
 * `GMT`/`UTC`/`UT`/`Z` always resolve to `+0000`. Any other named timezone
 * must be supplied in `timezones` (abbreviation → offset minutes); an
 * unmapped named zone throws {@link XmltvDateError} so it surfaces and can be
 * fixed by adding a mapping rather than being silently mis-assumed as UTC.
 */
export function parseXmltvDate(value: string, timezones?: XmltvTimezoneOffsets): XmltvDate {
  let start = 0;
  let end = value.length;

  while (start < end && isSpace(value.charCodeAt(start))) {
    start++;
  }

  while (end > start && isSpace(value.charCodeAt(end - 1))) {
    end--;
  }

  let digitsEnd = start;

  while (digitsEnd < end) {
    const code = value.charCodeAt(digitsEnd);

    if (code < ZERO || code > NINE) {
      break;
    }

    digitsEnd++;
  }

  const count = digitsEnd - start;

  if (count === 0) {
    throw new XmltvDateError(value, 'expected a datetime, found no digits', start);
  }
  if (count < 4) {
    throw new XmltvDateError(value, 'datetime must begin with a 4-digit year', start);
  }
  if (count > 14) {
    throw new XmltvDateError(
      value,
      'datetime has too many digits (YYYYMMDDhhmmss at most)',
      start + 14,
    );
  }
  if (count % 2 !== 0) {
    throw new XmltvDateError(
      value,
      'datetime needs an even digit count (YYYY, YYYYMM, YYYYMMDD, ...)',
      start + count - 1,
    );
  }

  const year = digits(value, start, start + 4);
  const month = count >= 6 ? digits(value, start + 4, start + 6) : 1;
  const day = count >= 8 ? digits(value, start + 6, start + 8) : 1;
  const hour = count >= 10 ? digits(value, start + 8, start + 10) : 0;
  const minute = count >= 12 ? digits(value, start + 10, start + 12) : 0;
  const second = count >= 14 ? digits(value, start + 12, start + 14) : 0;

  // Reject out-of-range fields (month 13, hour 25, ...) up front, before
  // constructing the Date — `Date.UTC` would otherwise silently roll them over
  // into a different, valid-looking instant. Each is reported with its own
  // reason and position within the value. Validating arithmetically (rather
  // than round-tripping through `getUTC*` on the constructed Date) keeps this
  // off the hot path: `parseXmltvDate` runs several times per programme.
  if (month < 1 || month > 12) {
    throw new XmltvDateError(value, 'month must be in 01–12', start + 4);
  }
  // Upper bound folds the month's real length in (so Feb 30 is caught here too).
  const maxDay = daysInMonth(year, month);

  if (day < 1 || day > maxDay) {
    throw new XmltvDateError(
      value,
      `day ${pad(day)} is out of range for month ${pad(month)}`,
      start + 6,
    );
  }
  if (hour > 23) {
    throw new XmltvDateError(value, 'hour must be in 00–23', start + 8);
  }
  if (minute > 59) {
    throw new XmltvDateError(value, 'minute must be in 00–59', start + 10);
  }
  if (second > 59) {
    throw new XmltvDateError(value, 'second must be in 00–59', start + 12);
  }
  // A year 0–99 is a two-digit year mistaken for four, which `Date.UTC` would
  // read as 1900–1999 and the first century is not either: refused explicitly.
  if (year < 100) {
    throw new XmltvDateError(value, 'year must be in 0100–9999', start);
  }

  // The wall clock the digits spell out, worked out rather than asked of
  // `Date.UTC`: the dearest step of a parse that runs twice a programme.
  const time =
    daysFromCivil(year, month, day) * DAY_MS + ((hour * 60 + minute) * 60 + second) * 1000;
  let offset = 0;
  let offsetStart = digitsEnd;

  while (offsetStart < end && isSpace(value.charCodeAt(offsetStart))) {
    offsetStart++;
  }

  if (offsetStart < end) {
    const sign = value.charCodeAt(offsetStart);

    if (sign === PLUS || sign === MINUS) {
      // Numeric `±HHMM` offset.
      if (end - offsetStart !== 5) {
        throw new XmltvDateError(value, 'timezone offset must be ±HHMM', offsetStart);
      }

      for (let i = offsetStart + 1; i < end; i++) {
        const code = value.charCodeAt(i);

        if (code < ZERO || code > NINE) {
          throw new XmltvDateError(value, 'timezone offset must be ±HHMM digits', i);
        }
      }

      const offH = digits(value, offsetStart + 1, offsetStart + 3);
      const offM = digits(value, offsetStart + 3, offsetStart + 5);

      if (offH > 23) {
        throw new XmltvDateError(value, 'timezone offset hours must be in 00–23', offsetStart + 1);
      }
      if (offM > 59) {
        throw new XmltvDateError(
          value,
          'timezone offset minutes must be in 00–59',
          offsetStart + 3,
        );
      }

      offset = sign === MINUS ? -(offH * 60 + offM) : offH * 60 + offM;
    } else {
      // Named timezone: resolve via the supplied map first, then the built-in
      // UTC set. An unknown abbreviation is rejected (rather than assumed UTC)
      // so it can be seen and fixed by adding it to `timezones`.
      const zone = value.slice(offsetStart, end).toUpperCase();
      const mapped = timezones?.[zone];

      if (mapped !== undefined) {
        // A function is asked about this datetime rather than the zone in
        // general: the wall clock the digits spell out, which is all anyone
        // can know before the offset it is in has been settled.
        offset = typeof mapped === 'function' ? mapped(new Date(time)) : mapped;

        if (!Number.isInteger(offset) || Math.abs(offset) > 23 * 60 + 59) {
          throw new XmltvDateError(
            value,
            `timezone "${zone}" resolved to ${offset}, which is not an offset in minutes`,
            offsetStart,
          );
        }
      } else if (!UTC_ZONES.has(zone)) {
        throw new XmltvDateError(
          value,
          `unknown timezone "${zone}" — add it to the timezone offset map`,
          offsetStart,
        );
      }
      // else: GMT/UTC/UT/Z — UTC, so `offset` stays 0.
    }
  }

  // Made once, at the instant the offset puts it. A zero offset is UTC, which
  // a date says by carrying none — so there is nothing to preserve.
  const date = new Date(time - offset * 60_000);

  if (offset !== 0) {
    setXmltvOffset(date, offset);
  }

  if (count < 14) {
    setXmltvPrecision(date, count);
  }

  return date;
}
