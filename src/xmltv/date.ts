import { resolveWall, xmltvZoneOffset } from './zone.js';

function pad(value: number, width = 2): string {
  return String(value).padStart(width, '0');
}

/**
 * How many digits an XMLTV datetime gives: four for the year, then two for each
 * field after it — `2026` a year, `20260807` a day, `20260807200000` a second.
 */
export type XmltvPrecision = 4 | 6 | 8 | 10 | 12 | 14;

/**
 * What every {@link XmltvDate} carries on its prototype, by which one is told
 * from anything else — by any installed copy of this package, `Symbol.for`
 * being shared where a class of each copy could never be the other's.
 */
const BRAND = Symbol.for('epg-tools.XmltvDate');

/**
 * What `structuredClone` stops at in an {@link XmltvDate}, and names in the
 * `DataCloneError` it throws. `Symbol.for`, as {@link BRAND} is: a comparison
 * that looks inside would tell the dates of two installed copies apart by it.
 */
const UNCLONEABLE = Symbol.for('an XmltvDate: copy a programme through JSON, with fromRecord');

/**
 * What the statics hand the constructor, and nothing outside this file can.
 * `private` stops TypeScript alone: `new XmltvDate('20260717200000')`, made as a
 * `Date` is, would be a date that is none, and a guide without the programme.
 */
const MADE_HERE = Symbol('made by a static of XmltvDate');

/**
 * An instant as XMLTV writes it: when, in which offset, and to how many digits.
 *
 * Immutable, so one can stand in several programmes. Compare two with
 * `getTime()` — or `<`, which reads the same milliseconds — never with `===`.
 *
 * Made by {@link XmltvDate.parse}, {@link XmltvDate.from} and
 * {@link XmltvDate.zoned}, which refuse what is no date and a year XMLTV has no
 * four digits for — here, where the value is still known, rather than where the
 * cache cannot read back what was written.
 */
export class XmltvDate {
  static {
    Object.defineProperty(this.prototype, BRAND, { value: true });
  }

  readonly #time: number;
  readonly #offset: number | null;
  readonly #precision: XmltvPrecision;
  /** Worked out when first asked for, then kept — see {@link text}. */
  #text: string | undefined;
  /**
   * The instant, the offset and the precision again, for what reads an object's
   * own fields and cannot see a `#private` one. A deep comparison does — a
   * test's `toEqual`, its `toMatchObject` — and would find any two dates the
   * same. So do `structuredClone` and `postMessage`, which drop the class and
   * would make a plain object of a date without a word: they stop at the
   * symbol, and throw.
   */
  // oxlint-disable-next-line eslint/no-unused-private-class-members
  private readonly _: object;

  private constructor(
    time: number,
    offset: number | null,
    precision: XmltvPrecision,
    made: typeof MADE_HERE,
  ) {
    if (made !== MADE_HERE) {
      throw new TypeError('An XmltvDate is made by XmltvDate.parse, from or zoned, not by new');
    }

    this.#time = time;
    // `-0000` is UTC, as `+0000` is, and says so the same way.
    this.#offset = offset === 0 ? 0 : offset;
    this.#precision = precision;
    this._ = { uncloneable: UNCLONEABLE, time, offset: this.#offset, precision };
  }

  /**
   * Parse an XMLTV datetime (`YYYYMMDDHHMMSS ±HHMM`). Truncated forms
   * (`YYYYMMDDHHMM`, `YYYYMMDD`, ...) are accepted; a missing offset means
   * UTC. Charcode-based — this runs at least twice per programme, and a
   * regex here is measurable on large guides. Throws {@link XmltvDateError}
   * (a `TypeError`) with a reason and index on invalid input.
   *
   * `GMT`/`UTC`/`UT`/`Z` resolve to `+0000`, unless `timezones` names them. Any
   * other named timezone must be supplied there (abbreviation → offset
   * minutes); an unmapped named zone throws {@link XmltvDateError} so it
   * surfaces and can be fixed by adding a mapping rather than being silently
   * mis-assumed as UTC.
   */
  static parse(value: string, timezones?: XmltvTimezoneOffsets): XmltvDate {
    let start = 0;
    let end = value.length;

    while (start < end && isSpace(value.charCodeAt(start))) {
      start++;
    }

    while (end > start && isSpace(value.charCodeAt(end - 1))) {
      end--;
    }

    // Each character read once, the day's eight digits into one number and the
    // time's six into another: most of what a parse costs is reading them.
    let ymd = 0;
    let hms = 0;
    let digitsEnd = start;

    while (digitsEnd < end) {
      const digit = value.charCodeAt(digitsEnd) - ZERO;

      if (digit < 0 || digit > 9) {
        break;
      }

      if (digitsEnd < start + 8) {
        ymd = ymd * 10 + digit;
      } else {
        hms = hms * 10 + digit;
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

    // What the text leaves out: the first month and day, and noughts after them.
    if (count < 8) {
      ymd = count === 4 ? ymd * 10_000 + 101 : ymd * 100 + 1;
    } else if (count < 14) {
      hms *= count === 12 ? 100 : 10_000;
    }

    const year = (ymd / 10_000) | 0;
    const month = ((ymd / 100) | 0) % 100;
    const day = ymd % 100;
    const hour = (hms / 10_000) | 0;
    const minute = ((hms / 100) | 0) % 100;
    const second = hms % 100;

    // Reject out-of-range fields (month 13, hour 25, ...) up front: the
    // arithmetic below would otherwise silently roll them over into a
    // different, valid-looking instant. Each is reported with its own reason
    // and position within the value.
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
    // None until the text gives one: what it leaves out it leaves to mean UTC,
    // and the date says so by saying nothing — see `toJSON`.
    let offset: number | null = null;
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

        let hhmm = 0;

        for (let i = offsetStart + 1; i < end; i++) {
          const digit = value.charCodeAt(i) - ZERO;

          if (digit < 0 || digit > 9) {
            throw new XmltvDateError(value, 'timezone offset must be ±HHMM digits', i);
          }

          hhmm = hhmm * 10 + digit;
        }

        const offH = (hhmm / 100) | 0;
        const offM = hhmm % 100;

        if (offH > 23) {
          throw new XmltvDateError(
            value,
            'timezone offset hours must be in 00–23',
            offsetStart + 1,
          );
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
          const resolved = typeof mapped === 'function' ? mapped(new Date(time)) : mapped;

          if (!Number.isInteger(resolved) || Math.abs(resolved) > 23 * 60 + 59) {
            throw new XmltvDateError(
              value,
              `timezone "${zone}" resolved to ${resolved}, which is not an offset in minutes`,
              offsetStart,
            );
          }

          offset = resolved;
        } else if (UTC_ZONES.has(zone)) {
          // GMT/UTC/UT/Z: UTC, and said so.
          offset = 0;
        } else {
          throw new XmltvDateError(
            value,
            `unknown timezone "${zone}" — add it to the timezone offset map`,
            offsetStart,
          );
        }
      }
    }

    return new XmltvDate(time - (offset ?? 0) * 60_000, offset, count as XmltvPrecision, MADE_HERE);
  }

  /**
   * An `XmltvDate` from any {@link DateInput}, written as `options` say — one
   * that is already an `XmltvDate`, and that the options leave as it was, comes
   * back as itself.
   *
   * A `Date`, a timestamp or a `Temporal.Instant` is an instant and nothing
   * about how to write it: `+0000`, to the second, unless `options` say
   * otherwise; a `Temporal.ZonedDateTime` says its offset. A number is a unix
   * timestamp in seconds, **except** at four, six or eight digits: `2025` is the
   * year, as `'2025'` is. That is what a source means when its JSON says
   * `{ year: 2025 }`, and no source means half past midnight on the 1st of
   * January 1970.
   */
  static from(value: DateInput, options?: XmltvDateOptions): XmltvDate {
    // First, since a date's year has to be one XMLTV can write where it is written.
    const asked = options?.offset === undefined ? null : checkedOffset(options.offset);
    let date: XmltvDate;

    if (value instanceof XmltvDate) {
      date = value;
    } else if (
      typeof value === 'string' ||
      (typeof value === 'number' && CALENDAR.test(String(value)))
    ) {
      // A year, a year-month or a year-month-day, written as a number because
      // that is how JSON hands one over. `2025` means what `'2025'` means: as a
      // unix timestamp it would be half past midnight on the 1st of January
      // 1970, and the widest of these — `99999999` — is still March 1973.
      date = XmltvDate.parse(String(value));
    } else if (typeof value === 'number' || value instanceof Date) {
      const time = value instanceof Date ? value.getTime() : new Date(value * 1000).getTime();

      // Outside those years in UTC and where it is written: at their very edge it
      // can be in one and not the other, which is for `checkedTime` to say.
      if (
        typeof value === 'number' &&
        !isWritable(time) &&
        !isWritable(time + (asked ?? 0) * 60_000)
      ) {
        throw new TypeError(
          `Invalid date value: ${value} is not a unix timestamp in seconds, of the years 0100–9999` +
            ' — milliseconds go in as new Date(ms)',
        );
      }

      date = new XmltvDate(checkedTime(time, asked), null, 14, MADE_HERE);
    } else {
      const api = runtimeTemporal();

      if (api !== undefined && value instanceof api.ZonedDateTime) {
        // To whole minutes, which is all XMLTV writes — and not what a zone's
        // local mean time before its first standard one was.
        const offset = checkedOffset(value.offsetNanoseconds / 60e9);
        const time = checkedTime(value.epochMilliseconds, asked ?? offset);

        date = new XmltvDate(time, offset, 14, MADE_HERE);
      } else if (api !== undefined && value instanceof api.Instant) {
        date = new XmltvDate(checkedTime(value.epochMilliseconds, asked), null, 14, MADE_HERE);
      } else {
        throw new TypeError(
          'Invalid date value: expected an XmltvDate, a Date, a Temporal.Instant or ' +
            'ZonedDateTime, a string or a number',
        );
      }
    }

    if (options?.offset === undefined && options?.precision === undefined) {
      return date;
    }

    const offset = asked ?? date.offset;
    const precision =
      options.precision === undefined
        ? keptBy(((offset ?? 0) - (date.offset ?? 0)) * 60_000, date.precision)
        : checkedPrecision(options.precision);

    return offset === date.offset && precision === date.precision
      ? date
      : new XmltvDate(checkedTime(date.getTime(), offset), offset, precision, MADE_HERE);
  }

  /**
   * A wall-clock time in a named zone, knowing the offset it was written in.
   *
   * ```ts
   * XmltvDate.zoned('2026-07-17 20:00', 'Europe/Bratislava'); // 18:00Z, +0200
   * XmltvDate.zoned('20261225183000', 'Europe/Bratislava'); // 17:30Z, +0100
   * ```
   *
   * The instant is what the guide is built and merged from; the offset is what it
   * is written with, so a listing reads as the source published it — which is what
   * XMLTV carries an offset for at all.
   *
   * Takes the XMLTV digit form or the ISO-ish one, truncated anywhere from the
   * year down. What it will not take is a time that already carries an offset:
   * something ending `+0200` or `Z` needs no zone to interpret it, and passing
   * both is a mistake worth hearing about rather than a preference to resolve.
   * {@link XmltvDate.parse} is for those.
   */
  static zoned(local: string, timeZone: string): XmltvDate {
    // A string checked for: a `null` or a number out of JSON is no local time.
    const fields = typeof local === 'string' ? LOCAL.exec(local.trim()) : null;

    if (fields === null) {
      throw new XmltvDateError(
        String(local),
        'expected a local datetime with no offset, such as "2026-07-17 20:00"' +
          // A number's digits may be right, and quoted here they read as text that is.
          (typeof local === 'number' ? ', as text and not as a number' : ''),
        0,
      );
    }

    const [, year, month, day, hour, minute, second] = fields;
    const fieldsGiven = [year, month, day, hour, minute, second].filter(
      (field) => field !== undefined,
    );
    const numbers = fieldsGiven.map(Number);
    const [y, mo = 1, d = 1, h = 0, mi = 0, sec = 0] = numbers;

    // Checked before the date is built rather than read back out of it, because
    // `Date.UTC` rolls anything out of range into something valid-looking and says
    // nothing: month 13 becomes January of the next year, 31 April becomes 1 May,
    // and a year of `0099` becomes 1999.
    if (
      y! < 100 ||
      mo < 1 ||
      mo > 12 ||
      d < 1 ||
      d > daysInMonth(y!, mo) ||
      h > 23 ||
      mi > 59 ||
      sec > 59
    ) {
      throw new XmltvDateError(local, 'expected a real date', 0);
    }

    const wall = Date.UTC(y!, mo - 1, d, h, mi, sec);
    const { instant, offset } = resolveWall(wall, timeZone);
    // Four digits for the year and two for each field after it, which is how
    // precision is counted.
    const given = (fieldsGiven.length * 2 + 2) as XmltvPrecision;
    // A time the clocks skipped is read past the gap, so a day that has no
    // midnight begins at an hour its own eight digits do not say.
    const precision = keptBy(instant + offset * 60_000 - wall, given);

    return new XmltvDate(instant, offset, precision, MADE_HERE);
  }

  /**
   * Any date as XMLTV writes it: an `XmltvDate` as it says — see
   * {@link XmltvDate.format} on one — and a plain `Date`, an instant and
   * nothing more, in UTC to the second.
   */
  static format(date: XmltvDate | Date, options?: FormatXmltvDateOptions): string {
    return (
      date instanceof XmltvDate ? date : new XmltvDate(date.getTime(), null, 14, MADE_HERE)
    ).format(options);
  }

  /** One made by any installed copy of this package — see {@link BRAND}. */
  static [Symbol.hasInstance](value: unknown): boolean {
    return (
      typeof value === 'object' &&
      value !== null &&
      (value as { [BRAND]?: unknown })[BRAND] === true
    );
  }

  /** Milliseconds since the epoch: what a guide sorts, joins and windows by. */
  getTime(): number {
    return this.#time;
  }

  /** The same milliseconds, so `a < b`, `a - b` and `new Date(d)` read them. */
  valueOf(): number {
    return this.#time;
  }

  /**
   * Minutes east of UTC it is written in — `60` for `+0100`, `0` for a `+0000`
   * that was given — or `null` where none was: parsed from a text with none,
   * or from a plain `Date`. XMLTV reads that as UTC, and so does this.
   */
  get offset(): number | null {
    return this.#offset;
  }

  /** How many digits it is written to — see {@link XmltvPrecision}. */
  get precision(): XmltvPrecision {
    return this.#precision;
  }

  /**
   * As an XMLTV attribute says it — `20261227200000 +0100`, its digits cut to
   * its precision. Worked out once and kept.
   */
  get text(): string {
    return (this.#text ??= textAt(this.#time, this.#offset ?? 0, this.#precision));
  }

  /**
   * As XMLTV writes it, as `options` say: {@link text} by default; the digits
   * alone with `offset: false`, as a production `<date>` is written; and fewer
   * of them with a `precision` coarser than its own.
   */
  format(options?: FormatXmltvDateOptions): string {
    const precision =
      options?.precision === undefined ? this.#precision : checkedPrecision(options.precision);
    const text =
      precision === this.#precision ? this.text : textAt(this.#time, this.#offset ?? 0, precision);

    return options?.offset === false ? text.slice(0, text.indexOf(' ')) : text;
  }

  /**
   * The same date `ms` later — or earlier, given a negative — in the same
   * offset.
   *
   * The **instant** moves, never the wall clock: a calendar add would be an
   * hour out on the two nights a year the clocks change. Its precision is kept
   * only where `ms` is a whole number of what its last digit stands for — a
   * source that published `2026080720` means "the 20:00 hour", and half an
   * hour on from that has no honest spelling at that precision, so it is said
   * in full instead.
   *
   * Throws where that is no date — given `NaN`, as a length a source left out
   * comes to once it is multiplied — or one of a year XMLTV cannot write.
   */
  shift(ms: number): XmltvDate {
    const time = new Date(this.#time + ms).getTime();

    if (!isWritable(time + (this.#offset ?? 0) * 60_000)) {
      throw new TypeError(
        `Invalid shift: ${shown(ms)} milliseconds from ${this.text} is ` +
          (Number.isNaN(time) ? 'no date' : 'outside the years 0100–9999'),
      );
    }

    return new XmltvDate(time, this.#offset, keptBy(ms, this.#precision), MADE_HERE);
  }

  /**
   * The same instant, written in `timeZone`'s offset at that instant — for a
   * source that gives an instant, an epoch or a UTC string, where the guide
   * should still read locally.
   *
   * Itself where it is the year 10000 there: `9999-12-31T23:59:59Z` is how a
   * source says there is no end, and XMLTV has four digits for a year.
   */
  inZone(timeZone: string): XmltvDate {
    const offset = xmltvZoneOffset(timeZone, new Date(this.#time));

    if (offset === this.#offset || !isWritable(this.#time + offset * 60_000)) {
      return this;
    }

    const moved = (offset - (this.#offset ?? 0)) * 60_000;

    return new XmltvDate(this.#time, offset, keptBy(moved, this.#precision), MADE_HERE);
  }

  /** The instant as a plain `Date`, for what wants one: `Intl`, a `Date` parameter. */
  toDate(): Date {
    return new Date(this.#time);
  }

  /**
   * The instant in UTC, as `Date` says it — `2026-12-27T19:00:00.000Z` — so
   * code written for a `Date` there keeps working: a log line, a request's
   * `from`, a context's `at(...).toISOString()`.
   */
  toISOString(): string {
    return new Date(this.#time).toISOString();
  }

  /**
   * The instant as a `Temporal.Instant`, as `Date`'s own `toTemporalInstant`
   * gives one. Throws in a runtime without Temporal, which Node.js has from 26.
   */
  toTemporalInstant(): TemporalInstant {
    return temporal().Instant.fromEpochMilliseconds(this.#time);
  }

  /**
   * The instant as a `Temporal.ZonedDateTime` in `timeZone` — or without one in
   * its own offset, `+02:00`, and `UTC` where it was given none — so that its
   * `hour`, `day` and the rest read the wall clock the source wrote. Throws in a
   * runtime without Temporal, which Node.js has from 26.
   */
  toZonedDateTime(timeZone?: string): TemporalZonedDateTime {
    return temporal()
      .Instant.fromEpochMilliseconds(this.#time)
      .toZonedDateTimeISO(timeZone ?? offsetZone(this.#offset));
  }

  /** {@link text}: what it is written as. */
  toString(): string {
    return this.text;
  }

  /**
   * As it was given: with its offset where it has one, and its digits alone
   * where its {@link offset} is `null`. So a programme put through
   * `JSON.stringify`, and the cache, which is that, keep a source's dates as
   * the source wrote them.
   *
   * Unlike {@link text}, the attribute a document writes, which always says
   * its offset: a reader may take a datetime without one for local time.
   */
  toJSON(): string {
    return this.#offset === null ? this.format({ offset: false }) : this.text;
  }

  /**
   * How Node's `console.log` and `util.inspect` show one: as {@link toJSON}
   * says it, so a date given no offset shows none — `XmltvDate [20260717200000
   * +0200]`, `XmltvDate [20260717183005]` — and coloured as a `Date` is.
   */
  [Symbol.for('nodejs.util.inspect.custom')](
    _depth?: number,
    options?: { stylize?: (text: string, style: string) => string },
  ): string {
    const given = this.toJSON();

    return `XmltvDate [${options?.stylize?.(given, 'date') ?? given}]`;
  }
}

/** Temporal, where the runtime has it: Node.js has it from 26, and 22 and 24 do not. */
function runtimeTemporal(): typeof Temporal | undefined {
  return (globalThis as { Temporal?: typeof Temporal }).Temporal;
}

/** {@link runtimeTemporal}, for what cannot be done without it. */
function temporal(): typeof Temporal {
  const api = runtimeTemporal();

  if (api === undefined) {
    throw new TypeError('This runtime has no Temporal: Node.js has it from version 26');
  }

  return api;
}

/** An offset as Temporal names a zone of it — `+02:00`, `-01:30` — and `UTC` for none given. */
function offsetZone(offset: number | null): string {
  if (offset === null) {
    return 'UTC';
  }

  const minutes = Math.abs(offset);

  return `${offset < 0 ? '-' : '+'}${two(Math.floor(minutes / 60))}:${two(minutes % 60)}`;
}

/** What was given, for a message: a string in quotes, `"60"` being no number though it reads as one. */
function shown(given: unknown): string {
  return typeof given === 'string' ? JSON.stringify(given) : String(given);
}

/** An offset given, checked: whole minutes within what XMLTV can write, ±23:59. */
function checkedOffset(offset: number): number {
  if (!Number.isInteger(offset) || Math.abs(offset) > 23 * 60 + 59) {
    throw new TypeError(`Invalid offset: ${shown(offset)} is not whole minutes within ±23:59`);
  }

  return offset;
}

/** An instant given, checked: one there is, whose year XMLTV can write in `offset`. */
function checkedTime(time: number, offset: number | null): number {
  if (!isWritable(time + (offset ?? 0) * 60_000)) {
    throw new TypeError(
      Number.isNaN(time)
        ? 'Invalid date value: received an Invalid Date'
        : `Invalid date value: ${new Date(time).toISOString()} is outside the years 0100–9999` +
            (offset === null ? '' : ` at ${offsetZone(offset)}`),
    );
  }

  return time;
}

/** Whether XMLTV can write a wall-clock time: one of the years {@link XmltvDate.parse} reads, and not `NaN`. */
function isWritable(wall: number): boolean {
  return wall >= FIRST_WALL && wall < PAST_WALL;
}

/** A precision given, checked: one of the digit counts XMLTV writes — an even one, from 4 to 14. */
function checkedPrecision(precision: number): XmltvPrecision {
  if (!(Number.isInteger(precision) && precision >= 4 && precision <= 14 && precision % 2 === 0)) {
    throw new TypeError(
      `Invalid precision: ${shown(precision)} is not 4, 6, 8, 10, 12 or 14 digits`,
    );
  }

  return precision as XmltvPrecision;
}

/**
 * How much of a local time was given: `2026`, `2026-07`, … down to the second,
 * with or without separators.
 *
 * The same digit counts XMLTV uses for precision, so a source that says only
 * `2026-07-17 20:00` is written back out as `202607172000` rather than gaining a
 * `:00` it never claimed.
 */
const LOCAL = /^(\d{4})(?:-?(\d{2})(?:-?(\d{2})(?:[T ]?(\d{2})(?::?(\d{2})(?::?(\d{2}))?)?)?)?)?$/;

/**
 * The digits a date keeps when its wall clock moves by `ms`: its own where that
 * is a whole number of what its last digit stands for, else all fourteen —
 * `20260717` read at +0200 is two in the morning, which eight digits would write
 * as midnight, a different instant.
 */
function keptBy(ms: number, precision: XmltvPrecision): XmltvPrecision {
  const unit = unitOf(precision);

  return ms === 0 || (unit !== undefined && ms % unit === 0) ? precision : 14;
}

/**
 * How many milliseconds a precision's last digit stands for — where it stands
 * for a fixed number of them. A date published to the year or the month says
 * nothing of fixed length, so there is no move that leaves it meaning what it
 * meant.
 */
function unitOf(precision: XmltvPrecision): number | undefined {
  switch (precision) {
    case 14:
      return 1000;
    case 12:
      return 60_000;
    case 10:
      return 3_600_000;
    case 8:
      return 86_400_000;
    default:
      return undefined;
  }
}

/**
 * The runtime's `Temporal.Instant`: Temporal's own type where TypeScript has
 * its lib (`ESNext.Temporal`), and `never` where it does not, so that no type
 * here asks a project for a lib it has not got.
 */
export type TemporalInstant = typeof globalThis extends {
  Temporal: { Instant: { prototype: infer Instant } };
}
  ? Instant
  : never;

/** The runtime's `Temporal.ZonedDateTime`, as {@link TemporalInstant} is its `Instant`. */
export type TemporalZonedDateTime = typeof globalThis extends {
  Temporal: { ZonedDateTime: { prototype: infer Zoned } };
}
  ? Zoned
  : never;

/**
 * A datetime {@link XmltvDate.from} and the builders take: an
 * {@link XmltvDate}; a `Date` or a `Temporal.Instant` (an instant, and nothing
 * about how to write it); a `Temporal.ZonedDateTime`, which says its offset; an
 * XMLTV datetime string (see {@link XmltvDate.parse}); or a **unix timestamp in
 * seconds** — milliseconds go in as `new Date(ms)`.
 */
export type DateInput =
  | XmltvDate
  | Date
  | TemporalInstant
  | TemporalZonedDateTime
  | string
  | number;

/** How {@link XmltvDate.from} is to write what it is given. */
export interface XmltvDateOptions {
  /**
   * The offset to write it in, in minutes east of UTC (`120` for `+0200`): the
   * instant stays where it is, and the digits move.
   */
  offset?: number;
  /** How many digits to write it to — see {@link XmltvPrecision}. */
  precision?: XmltvPrecision;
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
 * Whether a date input is an instant and nothing about how to write it — which
 * a builder writes in its own zone: a plain `Date`, a unix timestamp, a
 * `Temporal.Instant`, or an {@link XmltvDate} whose offset is `null`. Not one
 * whose offset was given, `+0000` included; not a string or a calendar-date
 * number, which say what they say.
 */
export function isBareInstant(value: DateInput): boolean {
  if (value instanceof XmltvDate) {
    return value.offset === null;
  }

  if (value instanceof Date) {
    return true;
  }

  if (typeof value === 'number') {
    return !CALENDAR.test(String(value));
  }

  const api = typeof value === 'object' ? runtimeTemporal() : undefined;

  return api !== undefined && value instanceof api.Instant;
}

function digitsOf(date: Date): string {
  return (
    `${pad(date.getUTCFullYear(), 4)}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}` +
    `${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}`
  );
}

/** How {@link XmltvDate.format} writes a date. */
export interface FormatXmltvDateOptions {
  /**
   * The trailing `±HHMM`: written by default; `false` for the digits alone, as
   * a programme's production `<date>` is written.
   */
  offset?: boolean;
  /** How many digits — fewer than the date's own, to write it coarser. See {@link XmltvPrecision}. */
  precision?: XmltvPrecision;
}

/** `'00'` to `'99'`: a two-digit field is a lookup, not a `padStart`. */
const TWO = Array.from({ length: 100 }, (_, n) => (n < 10 ? '0' : '') + n);

/** A two-digit field from the table — or padded, for one that is no whole number below 100. */
function two(value: number): string {
  return TWO[value] ?? pad(value);
}

const DAY_MS = 86_400_000;
/** The wall-clock times XMLTV can write: the years 0100 to 9999 — see {@link XmltvDate.parse}. */
const FIRST_WALL = Date.UTC(100, 0, 1);
const PAST_WALL = Date.UTC(10000, 0, 1);
/** Where the four digits of a year need no padding, and {@link digitsAt}'s arithmetic begins. */
const FIRST_FAST = Date.UTC(1000, 0, 1);

/** How many days {@link DAY_DIGITS} keeps. */
const DAYS_KEPT = 4096;

/**
 * Each day's `YYYYMMDD`, by the day counted from 1970-01-01: a guide's
 * thousands of dates fall on a handful of days, and the calendar is most of
 * what writing one costs. Emptied once full, rather than its oldest put out for
 * each new one, which a `Map` finds by walking past all those put out before it.
 */
const DAY_DIGITS = new Map<number, string>();

function digitsOfDay(day: number): string {
  let digits = DAY_DIGITS.get(day);

  if (digits === undefined) {
    digits = calendarDigits(day);

    if (DAY_DIGITS.size >= DAYS_KEPT) {
      DAY_DIGITS.clear();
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

/** {@link XmltvDate.text} of an instant, in an offset, to a precision. */
function textAt(time: number, offset: number, precision: XmltvPrecision): string {
  const digits = digitsAt(time + offset * 60_000);
  const abs = Math.abs(offset);

  return `${precision < 14 ? digits.slice(0, precision) : digits} ${offset < 0 ? '-' : '+'}${two((abs / 60) | 0)}${two(abs % 60)}`;
}

/**
 * `YYYYMMDDhhmmss` of a wall-clock time: worked out for a whole millisecond of
 * the years 1000 to 9999, and read off a `Date` for anything else — an Invalid
 * Date among them — as it always was.
 */
function digitsAt(wall: number): string {
  if (!(Number.isInteger(wall) && wall >= FIRST_FAST && wall < PAST_WALL)) {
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
 * XmltvDate.parse('20260717200000 CET', { CET: xmltvZone('Europe/Bratislava') });
 * ```
 */
export type XmltvTimezoneOffset = number | ((wall: Date) => number);

/**
 * A map from a named timezone abbreviation to what it resolves to, e.g.
 * `{ BST: 60, CEST: 120, CET: xmltvZone('Europe/Prague') }`. Keys must be
 * UPPERCASE — the abbreviation in the value is uppercased before lookup. Passed
 * to {@link XmltvDate.parse} (and via `timezones` in the parse options) to
 * resolve the named zones the DTD allows but that have no single correct offset.
 */
export type XmltvTimezoneOffsets = Record<string, XmltvTimezoneOffset>;

/** Days per month (index 0 = January); February handled via {@link isLeapYear}. */
const MONTH_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

/** How long a month is, February's leap day included. */
function daysInMonth(year: number, month: number): number {
  return month === 2 && isLeapYear(year) ? 29 : MONTH_DAYS[month - 1]!;
}

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

/**
 * Thrown by {@link XmltvDate.parse} for an invalid XMLTV datetime. Carries a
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
