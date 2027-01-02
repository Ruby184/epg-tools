import { fromRecord } from '../src/cache/codec.js';
import { XmltvDate } from '../src/xmltv/date.js';
import { execFileSync } from 'node:child_process';
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { inspect, isDeepStrictEqual } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import {
  escapeXml,
  escapeXmlAttribute,
  escapeXmlText,
  xmltvZone,
  xmltvZoneOffset,
  XmltvDateError,
  serializeChannel,
  serializeProgramme,
  serializeDocumentHeader,
  serializeDocumentFooter,
  serializeProcessingInstruction,
  writeXmltvStream,
  writeXmltvToFile,
  parseXmltvFile,
  parseXmltvStream,
  parseXmltvString,
  XmltvParseStream,
  XmltvSerializeStream,
} from '../src/xmltv/main.js';
import type {
  ExtensionRef,
  SerializeOptions,
  XmltvChannel,
  XmltvParseEvent,
  XmltvProgramme,
  XmltvWarning,
} from '../src/xmltv/main.js';

async function collect(source: Iterable<string> | AsyncIterable<string>): Promise<string> {
  let out = '';

  for await (const chunk of source) {
    out += chunk;
  }

  return out;
}

function* rechunk(document: string, size: number): Generator<string> {
  for (let i = 0; i < document.length; i += size) {
    yield document.slice(i, i + size);
  }
}

/**
 * Which parse entry point to reach for — both are thin wrappers over the same
 * `XmltvScanner.consume`, so they can never differ in parse *semantics*, only
 * in I/O framing:
 *
 * - `parseAll` (this helper) streams the input in small chunks. It is the
 *   DEFAULT for parse-behavior tests, especially malformed / edge / warning
 *   inputs, because the default 7-char split fuzzes chunk boundaries for free
 *   on exactly the inputs where `NEED_MORE` bugs hide. Pass an explicit
 *   `chunkSize` (and loop `[1, 16, whole]`) when a test's claim is streaming
 *   itself: position chunk-invariance, `NEED_MORE` retry/dedup, byte-split
 *   multibyte, truncation.
 * - `parseXmltvString` (used directly) is for the synchronous whole-document
 *   API surface and trivial inputs where chunking adds nothing.
 *
 * The `real-world fixture` block asserts `parseXmltvString(xml)` equals the
 * chunked stream on a rich document — the guard that the two stay in sync.
 */
async function parseAll(document: string, chunkSize = 7): Promise<XmltvParseEvent[]> {
  const events: XmltvParseEvent[] = [];

  for await (const event of parseXmltvStream(rechunk(document, chunkSize))) {
    events.push(event);
  }

  return events;
}

describe('escapeXml', () => {
  it('escapes special characters', () => {
    expect(escapeXml(`Tom & Jerry <"'>`)).toBe('Tom &amp; Jerry &lt;&quot;&apos;&gt;');
  });

  it('leaves plain text alone', () => {
    expect(escapeXml('Bez zmeny — ľščťžýáí')).toBe('Bez zmeny — ľščťžýáí');
  });

  it('escapes only what would end the value where it is going', () => {
    // Text between two tags: a quote is a quote and an apostrophe is an
    // apostrophe, which is how every other guide writes them.
    expect(escapeXmlText(`Charlie's "Angels" & <b>`)).toBe(`Charlie's "Angels" &amp; &lt;b&gt;`);
    // A double-quoted attribute: the double quote would end it, the apostrophe
    // would not.
    expect(escapeXmlAttribute(`Charlie's "Angels"`)).toBe(`Charlie's &quot;Angels&quot;`);
    // Said outright, for a caller writing somewhere this package does not.
    expect(escapeXml(`Charlie's "Angels"`, "'")).toBe(`Charlie&apos;s "Angels"`);
    expect(escapeXml(`Charlie's "Angels"`, '')).toBe(`Charlie's "Angels"`);
  });
});

describe('XmltvDate', () => {
  it('formats in UTC', () => {
    expect(XmltvDate.format(new Date('2026-07-17T20:30:05Z'))).toBe('20260717203005 +0000');
  });

  it('round-trips', () => {
    const date = new Date('2026-07-17T20:30:05Z');
    expect(XmltvDate.parse(XmltvDate.format(date)).getTime()).toBe(date.getTime());
  });

  it('parses non-UTC offsets', () => {
    expect(XmltvDate.parse('20260717203000 +0200').toISOString()).toBe('2026-07-17T18:30:00.000Z');
    expect(XmltvDate.parse('20260717203000 -0130').toISOString()).toBe('2026-07-17T22:00:00.000Z');
  });

  it('parses truncated forms as UTC', () => {
    expect(XmltvDate.parse('202607172030').toISOString()).toBe('2026-07-17T20:30:00.000Z');
    expect(XmltvDate.parse('20260717').toISOString()).toBe('2026-07-17T00:00:00.000Z');
  });

  it('parses the DTD example forms, including named timezones', () => {
    // Substring precision (YYYYMM) — assumed UTC.
    expect(XmltvDate.parse('200209').toISOString()).toBe('2002-09-01T00:00:00.000Z');
    expect(XmltvDate.parse('200209').precision).toBe(6);
    // Numeric offset.
    expect(XmltvDate.parse('19880523083000 +0300').toISOString()).toBe('1988-05-23T05:30:00.000Z');

    // Unambiguous named UTC zones resolve to an explicit +0000.
    for (const tz of ['GMT', 'UTC', 'UT', 'Z']) {
      const d = XmltvDate.parse(`200007281733 ${tz}`);
      expect(d.toISOString()).toBe('2000-07-28T17:33:00.000Z');
      expect(d.offset).toBe(0);
    }
    expect(XmltvDate.parse('200007281733Z').toISOString()).toBe('2000-07-28T17:33:00.000Z');

    // An unmapped named zone is rejected so it can be seen and fixed.
    expect(() => XmltvDate.parse('200007281733 BST')).toThrow(XmltvDateError);
  });

  it('resolves named timezones from a supplied offset map, and rejects unmapped ones', () => {
    const tz = { BST: 60, CET: 60, CEST: 120, EST: -300 };

    // BST == +0100 (per the DTD): 17:33 local → 16:33 UTC, offset preserved.
    const bst = XmltvDate.parse('200007281733 BST', tz);
    expect(bst.toISOString()).toBe('2000-07-28T16:33:00.000Z');
    expect(bst.offset).toBe(60);

    // Lower-case abbreviation in the value still matches the uppercase key.
    expect(XmltvDate.parse('200007281733 est', tz).offset).toBe(-300);

    // A zone absent from the map is rejected, naming the offender and where.
    try {
      XmltvDate.parse('200007281733 PST', tz);
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(XmltvDateError);
      expect((error as XmltvDateError).reason).toBe(
        'unknown timezone "PST" — add it to the timezone offset map',
      );
      expect((error as XmltvDateError).index).toBe(13);
    }

    // Built-in UTC zones resolve even without a map.
    expect(XmltvDate.parse('200007281733 GMT', tz).offset).toBe(0);
  });

  it('throws on garbage', () => {
    expect(() => XmltvDate.parse('not a date')).toThrow(TypeError);
  });

  it('rejects structurally valid but out-of-range dates instead of rolling them over', () => {
    expect(() => XmltvDate.parse('20261345')).toThrow(TypeError); // month 13
    expect(() => XmltvDate.parse('20260230')).toThrow(TypeError); // Feb 30
    expect(() => XmltvDate.parse('20260717250000')).toThrow(TypeError); // hour 25
    expect(() => XmltvDate.parse('20260717206000')).toThrow(TypeError); // minute 60
  });

  it('reports the reason and the index within the value on invalid dates', () => {
    const cases: [string, string, number][] = [
      ['20261345', 'month must be in 01–12', 4],
      ['20260230', 'day 30 is out of range for month 02', 6],
      ['20260717250000', 'hour must be in 00–23', 8],
      ['20260717203000 +0299', 'timezone offset minutes must be in 00–59', 18],
    ];

    for (const [value, reason, index] of cases) {
      try {
        XmltvDate.parse(value);
        expect.unreachable(`expected ${value} to throw`);
      } catch (error) {
        expect(error).toBeInstanceOf(XmltvDateError);
        expect((error as XmltvDateError).reason).toBe(reason);
        expect((error as XmltvDateError).index).toBe(index);
      }
    }
  });

  it('refuses what is no instant', () => {
    expect(() => XmltvDate.from(Number.NaN)).toThrow(TypeError);
    expect(() => XmltvDate.from(new Date('nope'))).toThrow(TypeError);
    expect(() => XmltvDate.from('20261345')).toThrow(TypeError);
  });

  it('keeps the offset the text gave, and writes it back', () => {
    expect(XmltvDate.parse('20260717203000 +0200').offset).toBe(120);
    expect(XmltvDate.parse('20260717203000 -0130').offset).toBe(-90);
    // A +0000 the text said is an offset of 0; none said is `null`. Both are
    // UTC, and both are written with the offset, which some readers would
    // otherwise take for their own local time.
    expect(XmltvDate.parse('20260717203000 +0000').offset).toBe(0);
    expect(XmltvDate.parse('202607172030').offset).toBeNull();
    expect(XmltvDate.parse('202607172030').text).toBe('202607172030 +0000');

    // Same wall-clock string comes back out, not a UTC-normalized one.
    expect(XmltvDate.format(XmltvDate.parse('20260717203000 +0200'))).toBe('20260717203000 +0200');
    expect(XmltvDate.format(XmltvDate.parse('20260717203000 -0130'))).toBe('20260717203000 -0130');
  });

  it('preserves the source precision and truncates the output to match', () => {
    expect(XmltvDate.parse('2026').precision).toBe(4);
    expect(XmltvDate.parse('20260717').precision).toBe(8);
    expect(XmltvDate.parse('20260717203000').precision).toBe(14);

    // `<date>`-style: no offset suffix, only the significant fields.
    expect(XmltvDate.format(XmltvDate.parse('2026'), { offset: false })).toBe('2026');
    expect(XmltvDate.format(XmltvDate.parse('20260717'), { offset: false })).toBe('20260717');
  });

  it('reads a short number as the calendar date it plainly is', () => {
    // What a source hands over as `{ year: 2025 }`, and what used to arrive as
    // half past midnight on the 1st of January 1970.
    expect(XmltvDate.format(XmltvDate.from(2025), { offset: false })).toBe('2025');
    expect(XmltvDate.format(XmltvDate.from(202_503), { offset: false })).toBe('202503');
    expect(XmltvDate.format(XmltvDate.from(20_250_102), { offset: false })).toBe('20250102');

    // The same answer the string gives, which is the whole rule.
    expect(XmltvDate.from(2025).getTime()).toBe(XmltvDate.from('2025').getTime());
    expect(XmltvDate.from(2025).precision).toBe(4);

    // And ten digits and up are still what they have always been: a real
    // timestamp begins there, and a calendar reading of one would be absurd.
    expect(XmltvDate.from(1_216_081_800).getTime()).toBe(1_216_081_800_000);
    // Nine digits is neither an XMLTV date form nor a plausible calendar
    // reading, so it stays a timestamp too.
    expect(XmltvDate.from(123_456_789).getTime()).toBe(123_456_789_000);
    // A month nobody has: refused rather than quietly read as seconds.
    expect(() => XmltvDate.from(20_261_345)).toThrow();
  });

  it('makes one from unix seconds, a string or a Date, with the offset and digits asked for', () => {
    expect(XmltvDate.from(1_216_081_800).getTime()).toBe(1_216_081_800_000);
    expect(XmltvDate.from('20260717203000 +0200').getTime()).toBe(Date.UTC(2026, 6, 17, 18, 30));

    // A Date is an instant and nothing more: no offset, every digit.
    const bare = XmltvDate.from(new Date('2026-07-17T18:30:00Z'));
    expect(bare.offset).toBeNull();
    expect(bare.precision).toBe(14);

    const asked = XmltvDate.from('20260717', { offset: 120, precision: 8 });
    expect(asked.offset).toBe(120);
    expect(asked.precision).toBe(8);
    expect(XmltvDate.format(asked)).toBe('20260717 +0200');

    // An XmltvDate's own are kept, the options' win, and nothing to change is
    // the same date back.
    const given = XmltvDate.parse('20260717203000 +0200');
    expect(XmltvDate.from(given)).toBe(given);
    expect(XmltvDate.from(given, { offset: 120, precision: 14 })).toBe(given);
    expect(XmltvDate.from(given, { offset: 0 }).offset).toBe(0);
    expect(XmltvDate.from(given, { offset: 0 }).getTime()).toBe(given.getTime());
  });

  it('is made by its statics alone, where no types say so either', () => {
    const Loose = XmltvDate as unknown as new (...given: unknown[]) => XmltvDate;

    expect(() => new Loose('20260717200000 +0200')).toThrow(/made by XmltvDate.parse, from or/);
    // As a Date is made: a year, a month, a day, an hour.
    expect(() => new Loose(2026, 6, 17, 20)).toThrow(TypeError);
    // And as this one is, but for what only its statics have.
    expect(() => new Loose(Date.UTC(2026, 6, 17), 120, 14)).toThrow(TypeError);
  });

  it('refuses an offset or a precision XMLTV cannot write', () => {
    const date = XmltvDate.parse('20260717203000 +0200');

    expect(() => XmltvDate.from(date, { offset: 24 * 60 })).toThrow(/within ±23:59/);
    expect(() => XmltvDate.from(date, { offset: -24 * 60 })).toThrow(/within ±23:59/);
    expect(() => XmltvDate.from(date, { offset: 1.5 })).toThrow(/whole minutes/);
    expect(() => XmltvDate.from(date, { precision: 7 as never })).toThrow(/is not 4, 6, 8/);
    expect(() => date.format({ precision: 16 as never })).toThrow(/is not 4, 6, 8/);
    // Text out of JSON is shown as text: the number it spells would be fine.
    expect(() => XmltvDate.from(date, { offset: '60' as never })).toThrow('offset: "60" is not');
    expect(() => date.format({ precision: '8' as never })).toThrow('precision: "8" is not');
    expect(() => date.shift('60000' as never)).toThrow('shift: "60000" milliseconds');
  });

  it('refuses a year XMLTV has no four digits for, and says what was given', () => {
    // Milliseconds where seconds belong: the year 58512.
    expect(() => XmltvDate.from(1_784_311_200_000)).toThrow(
      'Invalid date value: 1784311200000 is not a unix timestamp in seconds',
    );
    expect(() => XmltvDate.from(Number.POSITIVE_INFINITY)).toThrow(/Infinity is not a unix/);
    // How some sources write a date they have not got.
    expect(() => XmltvDate.from(new Date('0001-01-01T00:00:00Z'))).toThrow(
      'Invalid date value: 0001-01-01T00:00:00.000Z is outside the years 0100–9999',
    );
    expect(() => XmltvDate.from(new Date(Number.NaN))).toThrow(/received an Invalid Date/);

    // And one with no end: the last second there is, which is the year 10000
    // already in a zone east of UTC — where it is left as it was given.
    const never = XmltvDate.from(new Date('9999-12-31T23:59:59Z'));

    expect(never.inZone('Europe/Bratislava')).toBe(never);
    expect(never.inZone('America/New_York').text).toBe('99991231185959 -0500');
    // Where it is written is where its year has to be one of them.
    expect(() => XmltvDate.from(never, { offset: 60 })).toThrow(
      '9999-12-31T23:59:59.000Z is outside the years 0100–9999 at +01:00',
    );
    expect(XmltvDate.from(new Date('9999-12-31T23:59:59-05:00'), { offset: -300 }).text).toBe(
      '99991231235959 -0500',
    );
    // As a timestamp too, which is one all the same.
    expect(XmltvDate.from(253_402_318_799, { offset: -300 }).text).toBe('99991231235959 -0500');
    expect(() => XmltvDate.from(253_402_300_799, { offset: 60 })).toThrow(
      '9999-12-31T23:59:59.000Z is outside the years 0100–9999 at +01:00',
    );
    expect(() => never.shift(1000)).toThrow(
      '1000 milliseconds from 99991231235959 +0000 is outside the years 0100–9999',
    );
    // An hour on is the year 10000 in UTC, and not yet where it is written.
    expect(XmltvDate.parse('99991231190000 -0500').shift(3_600_000).text).toBe(
      '99991231200000 -0500',
    );
  });

  it('writes the form it was given as JSON: no offset where none was said', () => {
    expect(JSON.stringify(XmltvDate.parse('202607172030'))).toBe('"202607172030"');
    expect(JSON.stringify(XmltvDate.parse('20260717203000 +0000'))).toBe('"20260717203000 +0000"');
    expect(JSON.stringify(XmltvDate.parse('2026'))).toBe('"2026"');
    expect(JSON.stringify(XmltvDate.from(new Date('2026-07-17T18:30:05Z')))).toBe(
      '"20260717183005"',
    );

    // Which the parser reads back as the date it was.
    for (const text of ['202607172030', '20260717203000 +0000', '2026', '20260717 -0130']) {
      const date = XmltvDate.parse(text);
      expect(XmltvDate.parse(date.toJSON())).toEqual(date);
    }
  });

  it('formats itself with or without the offset, at its digits or fewer', () => {
    const date = XmltvDate.parse('20260717203005 +0200');

    expect(date.text).toBe('20260717203005 +0200');
    expect(`${date}`).toBe('20260717203005 +0200');
    expect(date.format()).toBe('20260717203005 +0200');
    expect(date.format({ offset: false })).toBe('20260717203005');
    expect(date.format({ precision: 8 })).toBe('20260717 +0200');
    expect(date.format({ offset: false, precision: 4 })).toBe('2026');
    // More digits than it was given, where they are asked for.
    expect(XmltvDate.parse('20260717 +0200').format({ precision: 14 })).toBe(
      '20260717000000 +0200',
    );
    // Asked of any Date, which has no offset of its own.
    expect(XmltvDate.format(new Date('2026-07-17T18:30:05Z'), { precision: 12 })).toBe(
      '202607171830 +0000',
    );
  });

  it('reads a datetime the same however it is written', () => {
    const date = XmltvDate.parse('20260717203000 +0200');

    expect(XmltvDate.parse(' 20260717203000+0200\n')).toEqual(date);
    expect(XmltvDate.parse('20260717203000 CEST', { CEST: 120 })).toEqual(date);
  });

  it('refuses to be cloned, rather than coming out as a plain object', () => {
    const start = XmltvDate.parse('20260717203000 +0200');
    const programme = { channel: 'one', start, title: [{ value: 'News' }] };

    // Said by name, with the way that works.
    expect(() => structuredClone(start)).toThrow(/XmltvDate: copy a programme through JSON/);
    expect(() => structuredClone(programme)).toThrow(DOMException);

    const { port1 } = new MessageChannel();

    expect(() => port1.postMessage(programme)).toThrow(/XmltvDate/);
    port1.close();

    // Which is this one.
    expect(fromRecord(JSON.parse(JSON.stringify(programme)))).toEqual(programme);
  });

  it('shifts by whole units at its own digits, and at every digit otherwise', () => {
    const hour = XmltvDate.parse('2026071720 +0200');
    const later = hour.shift(3_600_000);

    expect(later.text).toBe('2026071721 +0200');
    expect(hour.shift(90_000).precision).toBe(14);
    expect(hour.shift(90_000).text).toBe('20260717200130 +0200');
    // A length in seconds after a time given to the minute, as a context's `at` is.
    expect(XmltvDate.parse('202607172000 +0200').shift(5_430_000).text).toBe(
      '20260717213030 +0200',
    );
    // A new date; the one shifted is as it was.
    expect(hour.text).toBe('2026071720 +0200');
    // A year has no whole number of hours, and is a year still where it stays.
    expect(XmltvDate.parse('2026').shift(3_600_000).text).toBe('20260101010000 +0000');
    expect(XmltvDate.parse('2026').shift(0).text).toBe('2026 +0000');
    // Given no offset, it is given none by moving.
    expect(XmltvDate.parse('2026071720').shift(3_600_000)).toEqual(XmltvDate.parse('2026071721'));
  });

  it('shifts to a date there is, and says so where there is none', () => {
    const start = XmltvDate.parse('20260717200000 +0200');

    // What a length its source left out comes to.
    expect(() => start.shift(Number.NaN)).toThrow(
      'Invalid shift: NaN milliseconds from 20260717200000 +0200 is no date',
    );
    expect(() => start.shift(1e20)).toThrow(TypeError);
    // To the millisecond, which is as fine as an instant is.
    expect(start.shift(0.5)).toEqual(start);
  });

  it('moves to an offset that its digits cannot say at every digit, rather than to another instant', () => {
    // Midnight UTC is two in the morning in Bratislava: eight digits there
    // would say midnight there, two hours earlier.
    const day = XmltvDate.parse('20260717');
    const there = day.inZone('Europe/Bratislava');

    expect(there.getTime()).toBe(day.getTime());
    expect(there.text).toBe('20260717020000 +0200');
    expect(XmltvDate.from(day, { offset: 120 }).text).toBe('20260717020000 +0200');
    // Whole minutes stay whole minutes in any zone, which is what a context's
    // `at` is.
    expect(XmltvDate.parse('202607172030').inZone('Asia/Kolkata').text).toBe('202607180200 +0530');
    // And a precision asked for is the caller's to have.
    expect(XmltvDate.from(day, { offset: 120, precision: 8 }).text).toBe('20260717 +0200');
  });

  it('keeps its digits where the clock does not move, a year’s and a month’s included', () => {
    // From no offset to `+0000`, which is the same clock.
    expect(XmltvDate.parse('200209').inZone('UTC').text).toBe('200209 +0000');
    expect(XmltvDate.from(XmltvDate.parse('2026'), { offset: 0 }).text).toBe('2026 +0000');

    // The digits asked for, too, of an instant that does not fall on them.
    const evening = XmltvDate.from(new Date('2026-06-01T15:00:00Z'), { precision: 8 });

    expect(evening.inZone('UTC').text).toBe('20260601 +0000');
  });

  it('is a value: compared by its instant, and never changed', () => {
    const early = XmltvDate.parse('20260717200000 +0200');
    const late = XmltvDate.parse('20260717210000 +0200');

    expect(early < late).toBe(true);
    expect(+late - +early).toBe(3_600_000);
    // The instant, not the clock: 18:00Z, said as 20:00, is before 19:00Z.
    expect(early < XmltvDate.parse('20260717190000 +0000')).toBe(true);
    expect(early.toISOString()).toBe('2026-07-17T18:00:00.000Z');

    // A Date of its own, whatever is done to it.
    const date = early.toDate();
    expect(date.getTime()).toBe(early.getTime());
    date.setUTCHours(0);
    expect(early.toISOString()).toBe('2026-07-17T18:00:00.000Z');

    expect(() => {
      (early as { offset: number | null }).offset = 60;
    }).toThrow(TypeError);
  });

  it('takes the dates of another installed copy of the package for its own', async () => {
    vi.resetModules();

    const { XmltvDate: Theirs } = await import('../src/xmltv/date.js');
    const text = '20260717200000 +0200';
    const theirs = Theirs.parse(text);

    expect(Theirs).not.toBe(XmltvDate);
    expect(theirs instanceof XmltvDate).toBe(true);
    expect(new Date() instanceof XmltvDate).toBe(false);
    expect({} instanceof XmltvDate).toBe(false);

    expect(XmltvDate.from(theirs, { precision: 12 }).text).toBe('202607172000 +0200');
    expect(XmltvDate.format(theirs)).toBe(text);
    // And the same in a test, which looks inside.
    expect(theirs).toEqual(XmltvDate.parse(text));
    expect(theirs).not.toEqual(XmltvDate.parse('20260717200100 +0200'));
    expect(() => structuredClone(theirs)).toThrow(/XmltvDate: copy a programme through JSON/);
  });

  it('shows in a console as the form it was given', () => {
    expect(inspect(XmltvDate.parse('20260717200000 +0200'))).toBe(
      'XmltvDate [20260717200000 +0200]',
    );
    expect(inspect(XmltvDate.from(new Date('2026-07-17T18:30:05Z')))).toBe(
      'XmltvDate [20260717183005]',
    );
    expect(inspect({ date: XmltvDate.parse('2026') })).toBe('{ date: XmltvDate [2026] }');
    // In a Date's colour, where there is colour.
    expect(inspect(XmltvDate.parse('2026'), { colors: true })).toBe(
      'XmltvDate [\u001B[35m2026\u001B[39m]',
    );
  });

  // Node.js has Temporal from 26; on 22 and 24 these are left to the next test.
  const temporal = typeof Temporal !== 'undefined';

  it.skipIf(!temporal)(
    'gives a Temporal.Instant, and a ZonedDateTime on the clock it was written on',
    () => {
      const date = XmltvDate.parse('20260717200000 +0200');

      expect(date.toTemporalInstant().epochMilliseconds).toBe(date.getTime());

      const own = date.toZonedDateTime();

      expect([own.hour, own.offset, own.timeZoneId]).toEqual([20, '+02:00', '+02:00']);
      expect(XmltvDate.parse('20260717200000 -0130').toZonedDateTime().offset).toBe('-01:30');

      // One given no offset is UTC; and a zone asked for is the zone's clock.
      const bare = XmltvDate.parse('202607171800').toZonedDateTime();

      expect([bare.hour, bare.timeZoneId]).toEqual([18, 'UTC']);

      const there = date.toZonedDateTime('America/New_York');

      expect([there.hour, there.timeZoneId]).toEqual([14, 'America/New_York']);
    },
  );

  it.skipIf(!temporal)(
    'takes a Temporal.Instant as a bare instant, and a ZonedDateTime with its offset',
    () => {
      expect(XmltvDate.from(Temporal.Instant.from('2026-07-17T18:00:00Z'))).toEqual(
        XmltvDate.from(new Date('2026-07-17T18:00:00Z')),
      );

      const zoned = Temporal.ZonedDateTime.from('2026-07-17T20:00[Europe/Bratislava]');

      expect(XmltvDate.from(zoned).text).toBe('20260717200000 +0200');
      expect(XmltvDate.from(zoned, { precision: 12 }).text).toBe('202607172000 +0200');
      // One that is at UTC says so, where an Instant says nothing.
      expect(XmltvDate.from(zoned.withTimeZone('UTC')).offset).toBe(0);
      // A zone's local mean time, before its first standard one, is no whole
      // number of minutes, which is all XMLTV writes.
      expect(() =>
        XmltvDate.from(Temporal.ZonedDateTime.from('1880-01-01T00:00[Europe/Bratislava]')),
      ).toThrow(/whole minutes/);

      // The year XMLTV can write is the one where it is written, as with a Date.
      const last = Temporal.ZonedDateTime.from('9999-12-31T23:59:59-05:00[-05:00]');

      expect(XmltvDate.from(last).text).toBe('99991231235959 -0500');
      expect(XmltvDate.from(last.toInstant(), { offset: -300 }).text).toBe('99991231235959 -0500');
      expect(() => XmltvDate.from(last, { offset: 0 })).toThrow('at +00:00');
      expect(() => XmltvDate.from(last.toInstant())).toThrow(/outside the years 0100–9999$/);

      const past = Temporal.ZonedDateTime.from('+010000-01-01T00:59:59+01:00[+01:00]');

      expect(() => XmltvDate.from(past)).toThrow('at +01:00');
      expect(XmltvDate.from(past, { offset: 0 }).text).toBe('99991231235959 +0000');
    },
  );

  it('says so where there is no Temporal, and what it takes when given what it does not', () => {
    expect(() => XmltvDate.from({} as never)).toThrow(/expected an XmltvDate, a Date/);

    vi.stubGlobal('Temporal', undefined);

    try {
      expect(() => XmltvDate.parse('2026').toTemporalInstant()).toThrow(
        /no Temporal: Node.js has it from version 26/,
      );
      expect(() => XmltvDate.parse('2026').toZonedDateTime()).toThrow(/no Temporal/);
      expect(() => XmltvDate.from({} as never)).toThrow(/expected an XmltvDate, a Date/);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('is equal in a test only to a date at the same instant, offset and digits', () => {
    const date = XmltvDate.parse('20260717200000 +0200');
    const same = XmltvDate.from(new Date('2026-07-17T18:00:00Z'), { offset: 120 });

    // One asked for its text, which it then keeps, and one not.
    expect(date.text).toBe('20260717200000 +0200');
    expect(same).not.toBe(date);
    expect(same).toStrictEqual(date);
    expect(date).not.toEqual(XmltvDate.parse('20260717190000 +0100')); // the offset
    expect(XmltvDate.parse('2026 +0000')).not.toEqual(XmltvDate.parse('2026')); // whether one was given
    expect(date).not.toEqual(XmltvDate.from(date, { precision: 12 })); // the digits
    expect(date).not.toEqual(XmltvDate.parse('20260717200100 +0200')); // the instant
    expect(date).not.toEqual({});

    // Inside a programme, matched whole or in part, and whatever compares them:
    // each finds its own way in, and none can see a `#private` field.
    const programme = { channel: 'one', start: date };
    const later = { start: XmltvDate.parse('20260717200100 +0200') };

    expect(programme).toMatchObject({ start: same });
    expect(programme).not.toMatchObject(later);
    expect(programme).not.toEqual({ channel: 'one', ...later });
    expect(programme).not.toEqual(expect.objectContaining(later));
    expect(isDeepStrictEqual(date, same)).toBe(true);
    expect(isDeepStrictEqual(date, later.start)).toBe(false);
    // An instant its digits leave out is still another instant.
    expect(XmltvDate.from(new Date(0), { precision: 8 })).not.toEqual(
      XmltvDate.from(new Date(1000), { precision: 8 }),
    );
  });
});

const maximalProgramme: XmltvProgramme = {
  channel: 'one.example.tv',
  start: XmltvDate.parse('20260717203000 +0000'),
  stop: XmltvDate.parse('20260717220000 +0000'),
  pdcStart: XmltvDate.parse('20260717202900 +0000'),
  vpsStart: XmltvDate.parse('20260717203000 +0000'),
  showview: '123-456',
  videoplus: '987654',
  clumpidx: '0/2',
  title: [
    { value: 'Večerné správy & šport', lang: 'sk' },
    { value: 'Evening News', lang: 'en' },
  ],
  subTitle: [{ value: 'Denný prehľad', lang: 'sk' }],
  desc: [{ value: 'Správy <dňa>', lang: 'sk' }],
  credits: {
    director: ['Jana Novak'],
    actor: [
      { value: 'Peter Herec', role: 'moderátor' },
      {
        value: 'Eva Hostka',
        guest: true,
        image: [{ value: 'https://example.tv/eva.jpg', type: 'person' }],
      },
    ],
    producer: [
      {
        value: 'Prod Ucent',
        image: [{ value: 'https://example.tv/prod.jpg' }],
        url: [{ value: 'https://imdb.example/prod', system: 'imdb' }],
      },
    ],
    presenter: ['Milan Moderátor'],
  },
  date: XmltvDate.parse('2026'),
  category: [
    { value: 'News', lang: 'en' },
    { value: 'Správy', lang: 'sk' },
  ],
  keyword: [{ value: 'live' }],
  language: { value: 'Slovak', lang: 'en' },
  origLanguage: { value: 'Slovak' },
  length: { units: 'minutes', value: 90 },
  icon: [{ src: 'https://example.tv/e.png', width: 120, height: 80 }],
  url: ['https://example.tv/programme/1', { value: 'https://tvdb.example/1', system: 'thetvdb' }],
  country: [{ value: 'SK' }],
  episodeNum: [{ system: 'xmltv_ns', value: '0.5.' }],
  video: { present: true, colour: false, aspect: '16:9', quality: 'HDTV' },
  audio: { present: true, stereo: 'dolby digital' },
  previouslyShown: {
    start: XmltvDate.parse('20260710203000 +0000'),
    channel: 'one.example.tv',
  },
  premiere: { value: 'Premiéra', lang: 'sk' },
  lastChance: true,
  new: true,
  subtitles: [{ type: 'teletext', language: { value: 'Slovak' } }, { type: 'onscreen' }],
  rating: [{ system: 'VCHIP', value: 'TV-PG', icon: [{ src: 'https://example.tv/r.png' }] }],
  starRating: [{ system: 'imdb', value: '8/10' }],
  review: [{ type: 'text', source: 'Denník', reviewer: 'rk', lang: 'sk', value: 'Výborné' }],
  image: [
    { type: 'poster', size: '3', orient: 'P', system: 'tmdb', value: 'https://example.tv/p.jpg' },
  ],
};

const channels: XmltvChannel[] = [
  {
    id: 'one.example.tv',
    displayName: [{ value: 'Example One', lang: 'en' }, { value: 'Jednotka' }],
    icon: [{ src: 'https://example.tv/one.png', width: 100 }],
    url: ['https://example.tv'],
  },
  {
    id: 'two.example.tv',
    displayName: [{ value: 'Two & Co' }],
  },
];

describe('serialize', () => {
  it('serializes a channel, compact by default', () => {
    const xml = serializeChannel(channels[0]!);
    expect(xml).toContain('<channel id="one.example.tv">');
    expect(xml).toContain('<display-name lang="en">Example One</display-name>');
    expect(xml).toContain('<icon src="https://example.tv/one.png" width="100"/>');
    expect(xml).toContain('<url>https://example.tv</url>');
    // Compact: no whitespace between elements, no trailing newline.
    expect(xml).not.toContain('\n');
    expect(xml.startsWith('<channel ')).toBe(true);
    expect(xml.endsWith('</channel>')).toBe(true);
  });

  describe('baseUrl', () => {
    const relative: XmltvChannel = {
      id: 'one.example.tv',
      displayName: [{ value: 'One' }],
      icon: [{ src: '/logos/one.png' }, { src: 'https://cdn.example/two.png' }],
      url: ['/about/one'],
    };

    it('resolves every relative url, and leaves an absolute one alone', () => {
      const xml = serializeChannel(relative, { baseUrl: 'https://pi.local/' });

      expect(xml).toContain('<icon src="https://pi.local/logos/one.png"/>');
      // Somebody else's url: it already says where it is.
      expect(xml).toContain('<icon src="https://cdn.example/two.png"/>');
      expect(xml).toContain('<url>https://pi.local/about/one</url>');
    });

    it('does the same for a programme, its images and its people', () => {
      const xml = serializeProgramme(
        {
          channel: 'one.example.tv',
          start: XmltvDate.from(new Date('2026-07-17T20:30:00Z')),
          title: [{ value: 'A' }],
          icon: [{ src: 'stills/a.png' }],
          image: [{ value: '/art/a.jpg', type: 'poster' }],
          url: ['/programmes/a'],
          credits: { actor: [{ value: 'Somebody', image: [{ value: '/people/s.jpg' }] }] },
        },
        { baseUrl: 'https://pi.local/guide/' },
      );

      // Relative to the base's own path, as a relative url is.
      expect(xml).toContain('<icon src="https://pi.local/guide/stills/a.png"/>');
      expect(xml).toContain('>https://pi.local/art/a.jpg</image>');
      expect(xml).toContain('<url>https://pi.local/programmes/a</url>');
      expect(xml).toContain('>https://pi.local/people/s.jpg</image>');
    });

    it('writes the document unchanged without one', () => {
      expect(serializeChannel(relative)).toContain('<icon src="/logos/one.png"/>');
    });

    it('refuses a base that cannot make anything absolute', () => {
      // Quietly resolving nothing is the failure that gets found by reading the
      // guide, which is the one thing worth throwing over here.
      expect(() => serializeChannel(relative, { baseUrl: '/logos/' })).toThrow(
        /baseUrl must be an absolute url/,
      );
    });

    it('leaves an absolute url exactly as it came, rather than as a URL would rewrite it', () => {
      // Both halves of one decision: an already-absolute url is answered
      // without constructing a `URL` at all, which is what keeps a base from
      // costing anything on a guide whose pictures are already absolute — and
      // what keeps `new URL`'s normalising off somebody else's url.
      const xml = serializeChannel(
        {
          ...relative,
          icon: [{ src: 'https://CDN.example/x.png?a=b c' }],
          url: ['HTTPS://cdn.example'],
        },
        { baseUrl: 'https://pi.local/' },
      );

      expect(xml).toContain('<icon src="https://CDN.example/x.png?a=b c"/>');
      expect(xml).toContain('<url>HTTPS://cdn.example</url>');
    });

    it('gives a protocol-relative url the base’s scheme, and a data: nothing', () => {
      const xml = serializeChannel(
        {
          ...relative,
          icon: [{ src: '//cdn.example/three.png' }, { src: 'data:image/gif;base64,R0lGOD' }],
        },
        { baseUrl: 'https://pi.local/' },
      );

      // Its host is its own; only the scheme was missing, and "whatever scheme
      // this page used" means nothing in a document read somewhere else.
      expect(xml).toContain('<icon src="https://cdn.example/three.png"/>');
      expect(xml).toContain('<icon src="data:image/gif;base64,R0lGOD"/>');
    });

    it('takes a URL as it is', () => {
      expect(serializeChannel(relative, { baseUrl: new URL('https://pi.local/') })).toContain(
        '<icon src="https://pi.local/logos/one.png"/>',
      );
    });
  });

  it('pretty-prints with the indent option (spaces or a custom string)', () => {
    const spaces = serializeChannel(channels[0]!, { indent: 2 });
    expect(spaces.startsWith('  <channel ')).toBe(true);
    expect(spaces).toContain('\n    <display-name lang="en">Example One</display-name>\n');
    expect(spaces).toContain('\n    <icon ');
    expect(spaces.endsWith('  </channel>\n')).toBe(true);

    // A string indent works too; `indent: 2` is just sugar for two spaces.
    const tabs = serializeChannel(channels[0]!, { indent: '\t' });
    expect(tabs.startsWith('\t<channel ')).toBe(true);
    expect(tabs).toContain('\n\t\t<display-name lang="en">');
    expect(serializeChannel(channels[0]!, { indent: '  ' })).toBe(spaces);
  });

  it('serializes a maximal programme in DTD order', () => {
    const xml = serializeProgramme(maximalProgramme);
    expect(xml).toContain(
      '<programme start="20260717203000 +0000" stop="20260717220000 +0000"' +
        ' pdc-start="20260717202900 +0000" vps-start="20260717203000 +0000"' +
        ' showview="123-456" videoplus="987654" channel="one.example.tv" clumpidx="0/2">',
    );
    expect(xml).toContain('<title lang="sk">Večerné správy &amp; šport</title>');
    expect(xml).toContain('<desc lang="sk">Správy &lt;dňa&gt;</desc>');
    expect(xml).toContain('<actor role="moderátor">Peter Herec</actor>');
    expect(xml).toContain(
      '<actor guest="yes">Eva Hostka<image type="person">https://example.tv/eva.jpg</image></actor>',
    );
    expect(xml).toContain(
      '<producer>Prod Ucent<image>https://example.tv/prod.jpg</image><url system="imdb">https://imdb.example/prod</url></producer>',
    );
    expect(xml).toContain('<length units="minutes">90</length>');
    expect(xml).toContain('<url system="thetvdb">https://tvdb.example/1</url>');
    expect(xml).toContain('<episode-num system="xmltv_ns">0.5.</episode-num>');
    expect(xml).toContain('<video>');
    expect(xml).toContain('<present>yes</present>');
    expect(xml).toContain('<colour>no</colour>');
    expect(xml).toContain('<aspect>16:9</aspect>');
    expect(xml).toContain('<quality>HDTV</quality>');
    expect(xml).toContain('<audio>');
    expect(xml).toContain('<stereo>dolby digital</stereo>');
    expect(xml).toContain(
      '<previously-shown start="20260710203000 +0000" channel="one.example.tv"/>',
    );
    expect(xml).toContain('<premiere lang="sk">Premiéra</premiere>');
    expect(xml).toContain('<last-chance/>');
    expect(xml).toContain('<new/>');
    expect(xml).toContain('<subtitles type="onscreen"/>');
    expect(xml).toContain('<star-rating system="imdb">');
    expect(xml).toContain(
      '<image type="poster" size="3" orient="P" system="tmdb">https://example.tv/p.jpg</image>',
    );

    // DTD ordering: title before credits before category before rating
    const order = [
      '<title',
      '<credits>',
      '<date>',
      '<category',
      '<icon',
      '<episode-num',
      '<video>',
      '<audio>',
      '<previously-shown',
      '<premiere',
      '<rating',
      '<review',
    ];
    const positions = order.map((tag) => xml.indexOf(tag));
    expect(positions.every((p) => p >= 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
  });

  it('round-trips a start offset and a precision-truncated <date> through serialize/parse', () => {
    const xml = serializeProgramme({
      channel: 'x',
      start: XmltvDate.parse('20260717203000 +0200'),
      title: [{ value: 'T' }],
      date: XmltvDate.parse('1999'),
    });

    // Offset kept on start; <date> emitted bare (no time, no offset).
    expect(xml).toContain('start="20260717203000 +0200"');
    expect(xml).toContain('<date>1999</date>');

    const parsed = parseXmltvString(`<tv>${xml}</tv>`).programmes[0]!;
    expect(parsed.start.offset ?? 0).toBe(120);
    expect(parsed.start.getTime()).toBe(Date.UTC(2026, 6, 17, 18, 30));
    expect(parsed.date!.precision).toBe(4);
  });

  it('omits absent optional fields', () => {
    const xml = serializeProgramme({
      channel: 'x',
      start: XmltvDate.from(new Date('2026-07-17T00:00:00Z')),
      title: [{ value: 'T' }],
    });
    expect(xml).not.toContain('<desc');
    expect(xml).not.toContain('<credits');
    expect(xml).not.toContain('stop=');
  });

  it('assembles a whole document by hand from header/footer + element serializers', () => {
    const meta = { generatorInfoName: 'epg-tools' };
    const xml =
      serializeDocumentHeader(meta) +
      channels.map((channel) => serializeChannel(channel)).join('') +
      serializeProgramme(maximalProgramme) +
      serializeDocumentFooter();

    const doc = parseXmltvString(xml);
    expect(doc.meta).toEqual(meta);
    expect(doc.channels).toEqual(channels);
    expect(doc.programmes).toEqual([maximalProgramme]);

    // Header/footer honour indent (same options API as the element serializers).
    expect(serializeDocumentHeader(undefined, { indent: 2 })).toBe(
      '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE tv SYSTEM "xmltv.dtd">\n<tv>\n',
    );
    expect(serializeDocumentFooter({ indent: 2 })).toBe('</tv>\n');
    expect(serializeDocumentFooter()).toBe('</tv>'); // compact: no trailing newline
  });
});

/**
 * The same fixtures, carrying a provider extension at every level that can
 * hold one — attributes and elements, nested and flat.
 */
const extendedProgramme: XmltvProgramme = {
  ...maximalProgramme,
  extraAttributes: { uniqueID: 'ev-123456' },
  title: [
    { value: 'Večerné správy & šport', lang: 'sk', extraAttributes: { source: 'feed' } },
    { value: 'Evening News', lang: 'en' },
  ],
  category: [{ value: 'News', lang: 'en', extraAttributes: { eit: '0x23' } }],
  icon: [{ src: 'https://example.tv/e.png', extraAttributes: { cdn: 'edge' } }],
  url: [{ value: 'https://tvdb.example/1', system: 'thetvdb', extraAttributes: { rel: 'alt' } }],
  credits: {
    director: [{ value: 'Jana Novak', extra: [{ name: 'medal', value: 'gold' }] }],
    extra: [{ name: 'award', value: 'Emmy' }],
  },
  length: { units: 'minutes', value: 90, extraAttributes: { approx: 'yes' } },
  episodeNum: [{ system: 'xmltv_ns', value: '0.5.', extraAttributes: { verified: 'no' } }],
  video: {
    present: true,
    extraAttributes: { pipeline: 'hw' },
    extra: [{ name: 'hdr', value: 'dolby-vision' }],
  },
  audio: { present: true, extra: [{ name: 'codec', value: 'eac3' }] },
  previouslyShown: { channel: 'one.example.tv', extraAttributes: { certain: 'no' } },
  subtitles: [
    {
      type: 'teletext',
      extraAttributes: { page: '888' },
      extra: [{ name: 'note', value: 'live' }],
    },
  ],
  rating: [
    {
      system: 'VCHIP',
      value: 'TV-PG',
      extraAttributes: { body: 'fcc' },
      extra: [{ name: 'why', value: 'language' }],
    },
  ],
  review: [{ type: 'text', value: 'Výborné', extraAttributes: { stars: '4' } }],
  image: [{ value: 'https://example.tv/p.jpg', extraAttributes: { hash: 'abc' } }],
  extra: [
    { name: 'lcn', value: '12' },
    { name: 'crid', attributes: { kind: 'series' }, children: [{ name: 'series', value: 'abc' }] },
  ],
};

const extendedChannel: XmltvChannel = {
  id: 'one.example.tv',
  displayName: [{ value: 'Example One', lang: 'en', extraAttributes: { primary: 'yes' } }],
  icon: [{ src: 'https://example.tv/one.png', extraAttributes: { cdn: 'edge' } }],
  extraAttributes: { 'data-src': 'acme' },
  extra: [{ name: 'lcn', value: '101' }],
};

/** Where a parsed document still carries an extension, as a list of paths. */
function extensionsIn(value: unknown, path = ''): string[] {
  if (Array.isArray(value)) {
    return value.flatMap((item, index) => extensionsIn(item, `${path}[${index}]`));
  }

  if (value === null || typeof value !== 'object' || value instanceof Date) {
    return [];
  }

  return Object.entries(value).flatMap(([key, child]) =>
    key === 'extra' || key === 'extraAttributes'
      ? [`${path}.${key}`]
      : extensionsIn(child, `${path}.${key}`),
  );
}

describe('provider extensions on the way out', () => {
  /** One document by hand, so every serializer sees the same policy. */
  function write(extensions?: SerializeOptions['extensions']): string {
    // Built conditionally rather than passed as `undefined`: the default is
    // "the option was not given", which is not the same value.
    const options = extensions === undefined ? undefined : { extensions };

    return (
      serializeDocumentHeader(
        { generatorInfoName: 'epg-tools', extraAttributes: { mine: '1' } },
        options,
      ) +
      serializeChannel(extendedChannel, options) +
      serializeProgramme(extendedProgramme, options) +
      serializeDocumentFooter(options)
    );
  }

  it('writes every one by default', () => {
    const xml = write();

    expect(xml).toContain('<tv generator-info-name="epg-tools" mine="1">');
    expect(xml).toContain('<channel id="one.example.tv" data-src="acme">');
    expect(xml).toContain('uniqueID="ev-123456"');
    expect(xml).toContain('<category lang="en" eit="0x23">News</category>');
    expect(xml).toContain('<crid kind="series"><series>abc</series></crid>');
    // Which is what makes the negative assertions below mean something.
    expect(extensionsIn(parseXmltvString(xml)).length).toBeGreaterThan(15);
  });

  it('leaves every one out with extensions: false, and nothing else', () => {
    const plain = parseXmltvString(write(false));

    expect(extensionsIn(plain)).toEqual([]);

    // The document the DTD does describe is untouched: same channel, same
    // programme, minus what was never in the DTD.
    expect(plain.meta).toEqual({ generatorInfoName: 'epg-tools' });
    expect(plain.channels[0]?.displayName).toEqual([{ value: 'Example One', lang: 'en' }]);
    expect(plain.programmes[0]?.title).toEqual([
      { value: 'Večerné správy & šport', lang: 'sk' },
      { value: 'Evening News', lang: 'en' },
    ]);
    expect(plain.programmes[0]?.rating).toEqual([{ system: 'VCHIP', value: 'TV-PG' }]);
  });

  it('lets an element left holding nothing collapse to what the DTD allows', () => {
    const xml = serializeProgramme(
      {
        channel: 'one.example.tv',
        start: XmltvDate.from(new Date('2026-07-17T20:30:00Z')),
        title: [{ value: 'News' }],
        credits: { extra: [{ name: 'award', value: 'Emmy' }] },
        video: { extra: [{ name: 'hdr', value: 'dolby-vision' }] },
        subtitles: [{ type: 'teletext', extra: [{ name: 'page', value: '888' }] }],
      },
      { extensions: false },
    );

    // Not a DTD requirement — `credits` stars every child, so `<credits/>` would
    // validate. It is dropped because an empty one says nothing, which is the
    // same reason `creditsElement` has always written nothing for no people.
    expect(xml).not.toContain('<credits');
    // These two may be empty, and are.
    expect(xml).toContain('<video/>');
    expect(xml).toContain('<subtitles type="teletext"/>');
  });

  it('keeps only the names an allowlist gives, attributes and elements alike', () => {
    const xml = write(['lcn', 'uniqueID']);

    expect(xml).toContain('uniqueID="ev-123456"');
    expect(xml).toContain('<lcn>101</lcn>');
    expect(xml).toContain('<lcn>12</lcn>');
    expect(xml).not.toContain('data-src');
    expect(xml).not.toContain('eit=');
    expect(xml).not.toContain('<crid');
    expect(xml).not.toContain('<award>');

    // The same array again: the resolved set is cached per array, not per call.
    const names = ['lcn'];
    expect(write(names)).toBe(write(names));
  });

  it('tells a filter what each extension is and which element carries it', () => {
    const seen: ExtensionRef[] = [];

    write((extension) => {
      seen.push(extension);
      return extension.on === 'programme';
    });

    expect(seen).toContainEqual({ kind: 'attribute', name: 'mine', on: 'tv' });
    expect(seen).toContainEqual({ kind: 'attribute', name: 'data-src', on: 'channel' });
    expect(seen).toContainEqual({ kind: 'attribute', name: 'eit', on: 'category' });
    expect(seen).toContainEqual({ kind: 'element', name: 'medal', on: 'director' });
    expect(seen).toContainEqual({ kind: 'element', name: 'hdr', on: 'video' });
    expect(seen).toContainEqual({ kind: 'element', name: 'lcn', on: 'channel' });
    expect(seen).toContainEqual({ kind: 'element', name: 'lcn', on: 'programme' });

    // And the answer is honoured per owner: one `lcn` survives, not the other.
    const kept = write((extension) => extension.on === 'programme');

    expect(kept).toContain('uniqueID="ev-123456"');
    expect(kept).toContain('<lcn>12</lcn>');
    expect(kept).not.toContain('<lcn>101</lcn>');
    expect(kept).not.toContain('data-src');
  });

  it('keeps a kept extension whole — its own attributes and children with it', () => {
    // The filter is asked about the extension, never about what is inside it:
    // `series` and `kind` are the provider's, and go out as they came in.
    const xml = write(['crid']);

    expect(xml).toContain('<crid kind="series"><series>abc</series></crid>');
  });

  it('leaves processing instructions alone — no DTD constrains one', () => {
    const instruction = { target: 'epg-cache', data: '{"n":1}', position: 'root' } as const;
    const xml = serializeDocumentHeader(undefined, {
      extensions: false,
      processingInstructions: [instruction],
    });

    expect(xml).toContain('<?epg-cache {"n":1}?>');
  });
});

describe('writeXmltvStream', () => {
  it('produces a full document with meta attributes', async () => {
    const xml = await collect(
      writeXmltvStream({
        meta: {
          date: XmltvDate.from(new Date('2026-07-17T00:00:00Z')),
          generatorInfoName: 'epg-tools',
          sourceInfoName: 'Test & Source',
        },
        channels,
        programmes: [maximalProgramme],
      }),
    );

    // Compact by default: header, doctype and root run together, no newlines.
    expect(
      xml.startsWith('<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE tv SYSTEM "xmltv.dtd"><tv'),
    ).toBe(true);
    expect(xml).not.toContain('\n');
    expect(xml).toContain('generator-info-name="epg-tools"');
    expect(xml).toContain('source-info-name="Test &amp; Source"');
    expect(xml).toContain('date="20260717000000 +0000"');
    expect(xml.endsWith('</tv>')).toBe(true);
    expect(xml.indexOf('<channel')).toBeLessThan(xml.indexOf('<programme'));
  });

  it('pretty-prints the whole document with the indent option', async () => {
    const xml = await collect(
      writeXmltvStream({ channels, programmes: [maximalProgramme] }, { indent: 2 }),
    );

    expect(
      xml.startsWith(
        '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE tv SYSTEM "xmltv.dtd">\n<tv',
      ),
    ).toBe(true);
    expect(xml).toContain('\n  <channel ');
    expect(xml).toContain('\n  <programme ');
    expect(xml).toContain('\n    <title ');
    expect(xml.endsWith('</tv>\n')).toBe(true);
    // Same content whichever way it is formatted.
    const compact = await collect(writeXmltvStream({ channels, programmes: [maximalProgramme] }));
    expect(parseXmltvString(xml)).toEqual(parseXmltvString(compact));
  });

  it('accepts async iterables', async () => {
    async function* channelGen() {
      yield channels[0]!;
    }
    async function* programmeGen() {
      yield maximalProgramme;
    }

    const xml = await collect(
      writeXmltvStream({ channels: channelGen(), programmes: programmeGen() }),
    );
    expect(xml).toContain('<channel id="one.example.tv">');
    expect(xml).toContain('<programme ');
  });
});

const xmllintAvailable = (() => {
  try {
    execFileSync('xmllint', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

describe.skipIf(!xmllintAvailable)('DTD validity (xmllint against official xmltv.dtd)', () => {
  it('a maximal document validates against the official DTD', async () => {
    const xml = await collect(
      writeXmltvStream({
        meta: {
          date: XmltvDate.from(new Date('2026-07-17T00:00:00Z')),
          sourceInfoName: 'Test Source',
          sourceInfoUrl: 'https://example.tv',
          sourceDataUrl: 'https://example.tv/data',
          generatorInfoName: 'epg-tools',
          generatorInfoUrl: 'https://example.tv/generator',
        },
        channels,
        programmes: [
          maximalProgramme,
          {
            channel: 'two.example.tv',
            start: XmltvDate.from(new Date('2026-07-18T06:00:00Z')),
            title: [{ value: 'Minimal' }],
          },
        ],
      }),
    );

    // The document references SYSTEM "xmltv.dtd", so validate it from a
    // directory containing the official DTD.
    const dir = await mkdtemp(join(tmpdir(), 'epg-dtd-'));

    try {
      await copyFile(join(import.meta.dirname, 'fixtures', 'xmltv.dtd'), join(dir, 'xmltv.dtd'));
      const file = join(dir, 'guide.xml');
      await writeFile(file, xml, 'utf8');

      // Throws (non-zero exit) on any validity error.
      expect(() =>
        execFileSync('xmllint', ['--noout', '--valid', file], { encoding: 'utf8' }),
      ).not.toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('a document carrying extensions validates once they are left out', async () => {
    const input = {
      meta: { generatorInfoName: 'epg-tools', extraAttributes: { mine: '1' } },
      channels: [extendedChannel],
      programmes: [extendedProgramme],
    };

    const dir = await mkdtemp(join(tmpdir(), 'epg-dtd-'));

    try {
      await copyFile(join(import.meta.dirname, 'fixtures', 'xmltv.dtd'), join(dir, 'xmltv.dtd'));

      const validate = async (options?: SerializeOptions): Promise<void> => {
        const file = join(dir, 'guide.xml');

        await writeFile(file, await collect(writeXmltvStream(input, options)), 'utf8');
        // Captured rather than inherited: two of the three calls below are
        // meant to fail, and their complaints are the assertion, not output.
        execFileSync('xmllint', ['--noout', '--valid', file], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      };

      // Which is the whole point of the option: the extensions a consumer like
      // tvheadend reads are exactly what no DTD can describe.
      await expect(validate()).rejects.toThrow();
      await expect(validate({ extensions: false })).resolves.toBeUndefined();

      // An allowlist is not a way around that — a kept extension is still one.
      await expect(validate({ extensions: ['lcn'] })).rejects.toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('warnings', () => {
  it('skips a programme with an invalid start, warns with line/col, and continues', async () => {
    const xml =
      '<tv>\n' +
      '  <programme start="garbage" channel="c"><title>Bad</title></programme>\n' +
      '  <programme start="20260717210000 +0000" channel="c"><title>Good</title></programme>\n' +
      '</tv>';

    for (const chunkSize of [1, 16, xml.length]) {
      const events = await parseAll(xml, chunkSize);
      const programmes = events.filter((e) => e.type === 'programme').map((e) => e.value);
      const warnings = events.filter((e) => e.type === 'warning').map((e) => e.value);

      expect(programmes).toHaveLength(1);
      expect((programmes[0] as XmltvProgramme).title).toEqual([{ value: 'Good' }]);
      expect(warnings).toEqual([
        {
          code: 'invalid-programme',
          message:
            'skipped <programme> with invalid start="garbage": expected a datetime, found no digits at index 0',
          line: 2,
          col: 3,
        },
      ]);
    }
  });

  it('skips a programme without a start attribute', async () => {
    const xml = '<tv><programme channel="c"><title>T</title></programme></tv>';
    const events = await parseAll(xml);

    expect(events.filter((e) => e.type === 'programme')).toEqual([]);
    expect(events.filter((e) => e.type === 'warning').map((e) => e.value.code)).toEqual([
      'invalid-programme',
    ]);
  });

  it('warns when a recognized attribute is present but empty', async () => {
    const xml =
      '<tv><programme start="20260717200000 +0000" channel="c" stop=""><title>T</title></programme></tv>';
    const events = await parseAll(xml);
    const warnings = events.filter((e) => e.type === 'warning').map((e) => e.value);

    expect(warnings.map((w) => ({ code: w.code, message: w.message }))).toContainEqual({
      code: 'invalid-attribute',
      message: 'empty value for stop on <programme> dropped',
    });
  });

  it('warns on an empty recognized attribute on the root <tv> element', async () => {
    const xml =
      '<tv date="" source-info-name=""><programme start="20260717200000 +0000" channel="c">' +
      '<title>T</title></programme></tv>';
    const events = await parseAll(xml);
    const messages = events.filter((e) => e.type === 'warning').map((e) => e.value.message);

    expect(messages).toContain('empty value for date on <tv> dropped');
    expect(messages).toContain('empty value for source-info-name on <tv> dropped');
  });

  it('resolves named timezones via the timezones parse option, and warns on unmapped ones', () => {
    const xml =
      '<tv><programme start="20260717203000 BST" stop="20260717210000 BST" channel="c">' +
      '<title>T</title></programme></tv>';

    // With a mapping the programme parses and the offset is preserved.
    const mapped = parseXmltvString(xml, { timezones: { BST: 60 } });
    expect(mapped.programmes).toHaveLength(1);
    expect(mapped.programmes[0]!.start.offset).toBe(60);
    expect(mapped.programmes[0]!.stop!.text).toBe('20260717210000 +0100');
    expect(mapped.warnings).toEqual([]);

    // Without it the unknown zone drops the programme with a naming warning.
    const unmapped = parseXmltvString(xml);
    expect(unmapped.programmes).toHaveLength(0);
    expect(unmapped.warnings[0]!.message).toContain('unknown timezone "BST"');
  });

  it('warns on a duplicate single-occurrence element, keeping the first and skipping the repeat', () => {
    const head = '<tv><programme start="20260717200000 +0000" channel="c"><title>T</title>';
    const xml = `${head}<length units="minutes">30</length><length units="minutes">45</length></programme></tv>`;
    const doc = parseXmltvString(xml);

    // First wins; the repeat is dropped.
    expect(doc.programmes[0]!.length).toEqual({ units: 'minutes', value: 30 });

    const dup = doc.warnings.find((w) => w.message.startsWith('duplicate <length>'))!;
    expect(dup.message).toBe('duplicate <length> element ignored, keeping the first');
    expect(dup.code).toBe('invalid-element');
    // Anchored at the second <length> (the ignored one), not the first.
    expect(dup.col).toBe(xml.indexOf('<length', xml.indexOf('<length') + 1) + 1);
  });

  it('skips a duplicate structured element without parsing its subtree', () => {
    const xml =
      '<tv><programme start="20260717200000 +0000" channel="c"><title>T</title>' +
      '<video><aspect>16:9</aspect></video><video><aspect>4:3</aspect></video></programme></tv>';
    const doc = parseXmltvString(xml);

    expect(doc.programmes[0]!.video).toEqual({ aspect: '16:9' });
    expect(doc.warnings.map((w) => w.message)).toContain(
      'duplicate <video> element ignored, keeping the first',
    );
  });

  it('warns on and skips a duplicate nested single-occurrence child', () => {
    const xml =
      '<tv><programme start="20260717200000 +0000" channel="c"><title>T</title>' +
      '<video><aspect>16:9</aspect><aspect>4:3</aspect></video>' +
      '<rating><value>PG</value><value>R</value></rating>' +
      '</programme></tv>';
    const doc = parseXmltvString(xml);
    const p = doc.programmes[0]!;

    // First child of each kind wins.
    expect(p.video).toEqual({ aspect: '16:9' });
    expect(p.rating).toEqual([{ value: 'PG' }]);

    const messages = doc.warnings.map((w) => w.message);
    expect(messages).toContain('duplicate <aspect> in <video> ignored, keeping the first');
    expect(messages).toContain('duplicate <value> in <rating> ignored, keeping the first');
  });

  it('uses the same "empty value for" phrasing for an empty yes/no attribute', async () => {
    const xml =
      '<tv><programme start="20260717200000 +0000" channel="c"><title>T</title>' +
      '<credits><actor guest="">Ann</actor></credits></programme></tv>';
    const events = await parseAll(xml);
    const warnings = events.filter((e) => e.type === 'warning').map((e) => e.value);

    expect(warnings.map((w) => w.message)).toContain('empty value for guest on <actor> dropped');
  });

  it('warns once and skips a nested element found inside a text element', async () => {
    const xml =
      '<tv><programme start="20260717200000 +0000" channel="c">' +
      '<title>Hello <b>World</b></title></programme></tv>';
    const events = await parseAll(xml);
    const programme = events.find((e) => e.type === 'programme')!.value as XmltvProgramme;
    const warnings = events.filter((e) => e.type === 'warning').map((e) => e.value);

    expect(programme.title).toEqual([{ value: 'Hello' }]);
    expect(warnings).toEqual([
      {
        code: 'unknown-element',
        message: 'nested <b> inside text element <title> ignored',
        line: 1,
        col: expect.any(Number),
      },
    ]);
  });

  it('skips a programme without the required channel attribute', async () => {
    const xml = '<tv><programme start="20260717200000 +0000"><title>T</title></programme></tv>';
    const events = await parseAll(xml);
    const warnings = events.filter((e) => e.type === 'warning').map((e) => e.value);

    expect(events.filter((e) => e.type === 'programme')).toEqual([]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]!.code).toBe('invalid-programme');
    expect(warnings[0]!.message).toContain('without a channel attribute');
  });

  it('keeps the programme but warns when stop is invalid', async () => {
    const xml =
      '<tv><programme start="20260717200000 +0000" stop="nope" channel="c">' +
      '<title>T</title></programme></tv>';
    const events = await parseAll(xml);
    const programme = events.find((e) => e.type === 'programme')?.value as XmltvProgramme;
    const warnings = events.filter((e) => e.type === 'warning').map((e) => e.value);

    expect(programme.stop).toBeUndefined();
    expect(programme.title).toEqual([{ value: 'T' }]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]!.code).toBe('invalid-attribute');
    expect(warnings[0]!.message).toContain('invalid value "nope" for stop on <programme>');
  });

  it('anchors an invalid programme attribute at the attribute, not the tag', async () => {
    const line2 =
      '<programme start="20260717200000 +0000" stop="nope" channel="c"><title>T</title></programme>';
    const xml = `<tv>\n${line2}\n</tv>`;
    // 1-based column of the "stop" attribute name on line 2.
    const expectedCol = line2.indexOf('stop=') + 1;

    for (const chunkSize of [1, 16, xml.length]) {
      const warnings = (await parseAll(xml, chunkSize))
        .filter((e) => e.type === 'warning')
        .map((e) => e.value);

      expect(warnings).toEqual([
        {
          code: 'invalid-attribute',
          message:
            'invalid value "nope" for stop on <programme> dropped: expected a datetime, found no digits at index 0',
          line: 2,
          col: expectedCol,
        },
      ]);
    }
  });

  it('anchors an invalid child-element attribute at the attribute, not the element', async () => {
    const xml =
      '<tv><programme start="20260717200000 +0000" channel="c">' +
      '<title>T</title><image size="9">https://x.tv/f.jpg</image></programme></tv>';
    // Single line: 1-based column equals the 0-based index + 1.
    const expectedCol = xml.indexOf('size=') + 1;

    for (const chunkSize of [1, 16, xml.length]) {
      const warnings = (await parseAll(xml, chunkSize))
        .filter((e) => e.type === 'warning')
        .map((e) => e.value)
        .filter((w) => w.message.includes('size='));

      expect(warnings).toEqual([
        {
          code: 'invalid-attribute',
          message: 'invalid size="9" on <image> dropped',
          line: 1,
          col: expectedCol,
        },
      ]);
    }
  });

  it('does not duplicate warnings across chunk-boundary retries', async () => {
    // 1-byte chunks force the programme to be re-parsed once per byte;
    // buffered warnings must still be emitted exactly once.
    const xml =
      '<tv><programme start="20260717200000 +0000" stop="bad" channel="c">' +
      '<title>T</title></programme></tv>';
    const events = await parseAll(xml, 1);

    expect(events.filter((e) => e.type === 'warning')).toHaveLength(1);
    expect(events.filter((e) => e.type === 'programme')).toHaveLength(1);
  });

  it('drops an invalid <tv> date (anchored at the attribute) but keeps other meta and extras', async () => {
    const xml =
      '<tv date="notadate" generator-info-name="grabber" data-provider="acme">' +
      '<programme start="20260717200000 +0000" channel="c"><title>T</title></programme></tv>';
    const events = await parseAll(xml);
    const meta = events.find((e) => e.type === 'meta')?.value;
    const warnings = events.filter((e) => e.type === 'warning').map((e) => e.value);

    expect(meta).toEqual({
      generatorInfoName: 'grabber',
      extraAttributes: { 'data-provider': 'acme' },
    });
    expect(warnings).toEqual([
      {
        code: 'invalid-attribute',
        message:
          'invalid value "notadate" for date on <tv> dropped: expected a datetime, found no digits at index 0',
        line: 1,
        col: xml.indexOf('date=') + 1,
      },
    ]);
  });

  it('drops a <channel> without the required id, warns, and keeps parsing', async () => {
    // <channel id> is #REQUIRED by the DTD; a channel missing it is dropped
    // (body discarded) with a warning, and the following valid channel must
    // still parse — proving the discard leaves the scanner correctly placed.
    const xml =
      '<tv>' +
      '<channel><display-name>Orphan</display-name><icon src="https://x.tv/o.png"/></channel>' +
      '<channel id="good.tv"><display-name>Good</display-name></channel>' +
      '</tv>';

    for (const chunkSize of [1, 16, xml.length]) {
      const events = await parseAll(xml, chunkSize);
      const channels = events.filter((e) => e.type === 'channel').map((e) => e.value);
      const warnings = events.filter((e) => e.type === 'warning').map((e) => e.value);

      expect(channels).toEqual([{ id: 'good.tv', displayName: [{ value: 'Good' }] }]);
      expect(warnings).toEqual([
        {
          code: 'invalid-element',
          message: '<channel> without an id attribute dropped',
          line: 1,
          col: '<tv>'.length + 1,
        },
      ]);
    }
  });

  it('drops a self-closing <channel> without an id', async () => {
    const xml =
      '<tv><channel/><channel id="good.tv"><display-name>Good</display-name></channel></tv>';
    const events = await parseAll(xml);
    const channels = events.filter((e) => e.type === 'channel').map((e) => e.value);
    const warnings = events.filter((e) => e.type === 'warning').map((e) => e.value);

    expect(channels).toEqual([{ id: 'good.tv', displayName: [{ value: 'Good' }] }]);
    expect(warnings.map((w) => w.code)).toEqual(['invalid-element']);
  });

  it('warns about truncated input at end of stream', async () => {
    const xml =
      '<tv><programme start="20260717200000 +0000" channel="c"><title>Full</title></programme>' +
      '<programme start="20260717210000 +0000" channel="c"><title>Cut';
    const events = await parseAll(xml);
    const programmes = events.filter((e) => e.type === 'programme');
    const warnings = events.filter((e) => e.type === 'warning').map((e) => e.value);

    expect(programmes).toHaveLength(1);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]!.code).toBe('truncated-input');
  });

  it('keeps the first of a duplicated attribute and warns at the dropped later one', async () => {
    const line =
      '<programme start="20260717200000 +0000" channel="first" channel="second"><title>T</title></programme>';
    const xml = `<tv>${line}</tv>`;
    const events = await parseAll(xml);
    const programme = events.find((e) => e.type === 'programme')?.value as XmltvProgramme;
    const warnings = events.filter((e) => e.type === 'warning').map((e) => e.value);

    // First value wins, matching the first-wins rule for duplicate elements.
    expect(programme.channel).toBe('first');
    // Warning names the ignored later value, anchored at that later attribute.
    expect(warnings).toEqual([
      {
        code: 'invalid-attribute',
        message: 'duplicate attribute channel="second" ignored, keeping the first',
        line: 1,
        col: '<tv>'.length + line.indexOf('channel=', line.indexOf('channel=') + 1) + 1,
      },
    ]);
  });

  it('warns about unknown top-level elements', async () => {
    const xml =
      '<tv><junk attr="1">x</junk>' +
      '<programme start="20260717200000 +0000" channel="c"><title>T</title></programme></tv>';
    const events = await parseAll(xml);
    const warnings = events.filter((e) => e.type === 'warning').map((e) => e.value);

    expect(warnings).toHaveLength(1);
    expect(warnings[0]!.code).toBe('unknown-element');
    expect(warnings[0]!.message).toContain('<junk>');
    expect(events.filter((e) => e.type === 'programme')).toHaveLength(1);
  });

  it('warns about dropped invalid enum and element values', async () => {
    const xml =
      '<tv><programme start="20260717200000 +0000" channel="c">' +
      '<title>T</title>' +
      '<length units="parsecs">12</length>' +
      '<rating system="x"><icon src="https://x.tv/r.png"/></rating>' +
      '<image type="fanart" size="9" orient="landscape">https://x.tv/f.jpg</image>' +
      '</programme></tv>';
    const events = await parseAll(xml);
    const programme = events.find((e) => e.type === 'programme')?.value as XmltvProgramme;
    const codes = events
      .filter((e) => e.type === 'warning')
      .map((e) => e.value.code)
      .sort();

    expect(programme.length).toBeUndefined();
    expect(programme.rating).toBeUndefined();
    expect(programme.image).toEqual([{ value: 'https://x.tv/f.jpg' }]);
    expect(codes).toEqual([
      'invalid-attribute',
      'invalid-attribute',
      'invalid-attribute',
      'invalid-element',
      'invalid-element',
    ]);
  });

  it('keeps valid image size/orient enum values', async () => {
    const xml =
      '<tv><programme start="20260717200000 +0000" channel="c">' +
      '<title>T</title>' +
      '<image size="3" orient="P">https://x.tv/p.jpg</image>' +
      '</programme></tv>';
    const events = await parseAll(xml);
    const programme = events.find((e) => e.type === 'programme')?.value as XmltvProgramme;

    expect(programme.image).toEqual([{ value: 'https://x.tv/p.jpg', size: '3', orient: 'P' }]);
    expect(events.filter((e) => e.type === 'warning')).toEqual([]);
  });

  it('resolves yes/no fields to true, false, or undefined-with-warning, never a false negative', async () => {
    const xml =
      '<tv><programme start="20260717200000 +0000" channel="c">' +
      '<title>T</title>' +
      '<credits><actor guest="no">Bit Player</actor></credits>' +
      '<video><present>maybe</present><colour>no</colour></video>' +
      '<audio><present>yes</present></audio>' +
      '</programme></tv>';
    const events = await parseAll(xml);
    const programme = events.find((e) => e.type === 'programme')?.value as XmltvProgramme;
    const warnings = events.filter((e) => e.type === 'warning').map((e) => e.value);

    // explicit "no" -> false, never silently dropped to undefined
    expect(programme.credits?.actor?.[0]?.guest).toBe(false);
    expect(programme.video?.colour).toBe(false);
    // explicit "yes" -> true
    expect(programme.audio?.present).toBe(true);
    // garbage -> left unset (not coerced to false), with a warning
    expect(programme.video?.present).toBeUndefined();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]!.code).toBe('invalid-element');
    expect(warnings[0]!.message).toContain('<present> on <video>');
    // Anchored at the offending <present> child, not the enclosing <video>.
    expect(warnings[0]!.line).toBe(1);
    expect(warnings[0]!.col).toBe(xml.indexOf('<present>maybe') + 1);
  });

  it('writes an explicit guest="no" back, and nothing for a guest it was not told about', async () => {
    const events = await parseAll(
      '<tv><programme start="20260717200000 +0000" channel="c"><title>T</title>' +
        '<credits><actor guest="no">Bit Player</actor><actor>Lead</actor></credits>' +
        '</programme></tv>',
    );
    const programme = events.find((e) => e.type === 'programme')?.value as XmltvProgramme;
    const xml = serializeProgramme(programme);

    expect(xml).toContain('<actor guest="no">Bit Player</actor>');
    expect(xml).toContain('<actor>Lead</actor>');
  });

  it('anchors an invalid actor guest attribute at the attribute, not the <actor>', async () => {
    const xml =
      '<tv><programme start="20260717200000 +0000" channel="c"><title>T</title>' +
      '<credits><actor guest="maybe">Someone</actor></credits></programme></tv>';
    const events = await parseAll(xml);
    const programme = events.find((e) => e.type === 'programme')?.value as XmltvProgramme;
    const warnings = events.filter((e) => e.type === 'warning').map((e) => e.value);

    // Invalid yes/no -> left unset, never coerced.
    expect(programme.credits?.actor).toEqual([{ value: 'Someone' }]);
    expect(warnings).toEqual([
      {
        code: 'invalid-attribute',
        message: 'invalid value "maybe" for guest on <actor> dropped (expected yes|no)',
        line: 1,
        col: xml.indexOf('guest=') + 1,
      },
    ]);
  });
});

describe('processing instructions', () => {
  const withInstructions =
    '<?xml version="1.0"?><?epg-cache {"n":1}?><!DOCTYPE tv SYSTEM "xmltv.dtd">' +
    '<tv date="20260717000000 +0000"><?renderer skip?>' +
    '<programme start="20260717200000 +0000" channel="c"><title>T</title></programme></tv>' +
    '<?trailer done?>';

  it('surfaces them, in order and in place, and never the xml declaration', () => {
    const doc = parseXmltvString(withInstructions);

    expect(doc.processingInstructions).toEqual([
      { target: 'epg-cache', data: '{"n":1}', position: 'prolog' },
      { target: 'renderer', data: 'skip', position: 'root' },
      { target: 'trailer', data: 'done', position: 'epilog' },
    ]);
    // Which changes nothing about the document they were carried in.
    expect(doc.programmes).toHaveLength(1);
    expect(doc.warnings).toEqual([]);
  });

  it('yields one as an event, before what follows it', async () => {
    const types: string[] = [];

    for await (const event of parseXmltvStream(rechunk(withInstructions, 7))) {
      types.push(event.type);
    }

    expect(types).toEqual([
      'processing-instruction',
      'meta',
      'processing-instruction',
      'programme',
      'processing-instruction',
    ]);
  });

  it('reads a self-closing root as closed, so what follows it is epilog', () => {
    expect(parseXmltvString('<tv/><?after x?>').processingInstructions).toEqual([
      { target: 'after', data: 'x', position: 'epilog' },
    ]);
  });

  it('does not mistake a close tag that merely starts with tv for the root', () => {
    expect(
      parseXmltvString('<tv><tvguide></tvguide><?still-inside x?></tv>').processingInstructions,
    ).toEqual([{ target: 'still-inside', data: 'x', position: 'root' }]);
  });

  it('takes one with no data at all', () => {
    expect(parseXmltvString('<?bare?><tv></tv>').processingInstructions).toEqual([
      { target: 'bare', data: '', position: 'prolog' },
    ]);
  });

  it('keeps the data verbatim, decoding nothing and trimming no tail', () => {
    // No markup and no entity is recognized inside an instruction, so `data` is
    // whatever stood there — only the separator after the target is dropped.
    expect(parseXmltvString('<tv><?t   &amp;<b> a   ?></tv>').processingInstructions).toEqual([
      { target: 't', data: '&amp;<b> a   ', position: 'root' },
    ]);
  });

  it('writes each one where its position says', async () => {
    const xml = await collect(
      writeXmltvStream({
        meta: { generatorInfoName: 'epg-tools' },
        processingInstructions: [
          { target: 'before', data: '1', position: 'prolog' },
          { target: 'inside', data: '2', position: 'root' },
          { target: 'after', data: '3', position: 'epilog' },
          // A second root one, to show they keep their order among themselves.
          { target: 'inside-too', data: '4', position: 'root' },
        ],
        channels: [],
        programmes: [
          {
            channel: 'c',
            start: XmltvDate.from(new Date('2026-07-17T20:00:00Z')),
            title: [{ value: 'T' }],
          },
        ],
      }),
    );

    expect(xml).toBe(
      '<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE tv SYSTEM "xmltv.dtd">' +
        '<?before 1?><tv generator-info-name="epg-tools"><?inside 2?><?inside-too 4?>' +
        '<programme start="20260717200000 +0000" channel="c"><title>T</title></programme>' +
        '</tv><?after 3?>',
    );

    // And back out again, in the same places, which is the point of positions.
    expect(parseXmltvString(xml).processingInstructions).toEqual([
      { target: 'before', data: '1', position: 'prolog' },
      { target: 'inside', data: '2', position: 'root' },
      { target: 'inside-too', data: '4', position: 'root' },
      { target: 'after', data: '3', position: 'epilog' },
    ]);
  });

  it.each([
    ['in the prolog', '<?epg-cache {"n":2}?><tv date="20260717000000 +0000">', '</tv>', 'prolog'],
    ['inside the root', '<tv date="20260717000000 +0000"><?epg-cache {"n":2}?>', '</tv>', 'root'],
    ['in the epilog', '<tv date="20260717000000 +0000">', '</tv><?epg-cache {"n":2}?>', 'epilog'],
  ] as const)(
    'survives a parse piped into a serialize, %s',
    async (_where, opening, closing, position) => {
      const source = `<?xml version="1.0"?>${opening}<programme start="20260717200000 +0000" channel="c"><title>T</title></programme>${closing}`;
      const chunks: string[] = [];

      await pipeline(
        Readable.from([source]),
        new XmltvParseStream(),
        new XmltvSerializeStream(),
        async (out) => {
          for await (const chunk of out) chunks.push(String(chunk));
        },
      );

      const written = chunks.join('');

      expect(written).toContain('<?epg-cache {"n":2}?>');
      // The root's own attributes survived it either way.
      expect(written).toContain('date="20260717000000 +0000"');
      // And it came back out where it went in, not merely somewhere.
      expect(parseXmltvString(written).processingInstructions).toEqual([
        { target: 'epg-cache', data: '{"n":2}', position },
      ]);
    },
  );

  it('refuses a prolog instruction that arrives too late to write', async () => {
    const stream = new XmltvSerializeStream();

    await expect(
      pipeline(
        Readable.from([
          { type: 'meta', value: {} },
          {
            type: 'programme',
            value: { channel: 'c', start: new Date(), title: [{ value: 'T' }] },
          },
          {
            type: 'processing-instruction',
            value: { target: 'late', data: '', position: 'prolog' },
          },
        ]),
        stream,
        async (out) => {
          for await (const chunk of out) void chunk;
        },
      ),
    ).rejects.toThrow(/prolog processing instruction must precede/);
  });

  it('writes a root one that arrives after the content, where it arrived', async () => {
    // The header places the ones held before it, so this is the only path for a
    // root instruction that follows a programme — and it keeps the interleaving
    // rather than gathering them at the head the way the list-taking writer
    // must. Without it the event would fall through and never call back, which
    // hangs the stream rather than dropping anything.
    const source =
      '<?xml version="1.0"?><tv date="20260717000000 +0000"><?first a?>' +
      '<programme start="20260717200000 +0000" channel="c"><title>T</title></programme>' +
      '<?last b?></tv>';
    const chunks: string[] = [];

    await pipeline(
      Readable.from([source]),
      new XmltvParseStream(),
      new XmltvSerializeStream(),
      async (out) => {
        for await (const chunk of out) chunks.push(String(chunk));
      },
    );

    const written = chunks.join('');

    expect(written).toContain('<?first a?><programme');
    expect(written).toContain('</programme><?last b?></tv>');
    expect(parseXmltvString(written).processingInstructions).toEqual([
      { target: 'first', data: 'a', position: 'root' },
      { target: 'last', data: 'b', position: 'root' },
    ]);
  });

  it('writes an epilog one even when the document held nothing else', async () => {
    const chunks: string[] = [];

    await pipeline(
      Readable.from([
        {
          type: 'processing-instruction',
          value: { target: 'only', data: 'x', position: 'epilog' },
        },
      ]),
      new XmltvSerializeStream(),
      async (out) => {
        for await (const chunk of out) chunks.push(String(chunk));
      },
    );

    expect(chunks.join('')).toContain('</tv><?only x?>');
  });

  it('writes one back, with and without indentation', () => {
    const instruction = { target: 'epg-cache', data: '{"n":1}', position: 'root' } as const;

    expect(serializeProcessingInstruction(instruction)).toBe('<?epg-cache {"n":1}?>');
    // Indented like the channels and programmes it sits among, not flush left.
    expect(serializeProcessingInstruction(instruction, { indent: 2 })).toBe(
      '  <?epg-cache {"n":1}?>\n',
    );
    expect(serializeProcessingInstruction(instruction, { indent: '\t' })).toBe(
      '\t<?epg-cache {"n":1}?>\n',
    );
    expect(serializeProcessingInstruction({ target: 'bare', data: '', position: 'root' })).toBe(
      '<?bare?>',
    );
  });

  it('indents to the same column as the programmes it sits among', () => {
    const xml = [
      serializeDocumentHeader({}, { indent: 2 }),
      serializeProcessingInstruction(
        { target: 'epg-cache', data: '{}', position: 'root' },
        { indent: 2 },
      ),
      serializeProgramme(
        {
          channel: 'c',
          start: XmltvDate.from(new Date('2026-07-17T20:00:00Z')),
          title: [{ value: 'T' }],
        },
        { indent: 2 },
      ),
      serializeDocumentFooter({ indent: 2 }),
    ].join('');

    expect(xml).toContain('<tv>\n  <?epg-cache {}?>\n  <programme');
  });

  describe('refuses what XML cannot carry', () => {
    // There is no escape for `?>` inside a processing instruction — the grammar
    // excludes the sequence and entities are not recognized in there — so the
    // only honest answer is to refuse it rather than emit a document that reads
    // back as a truncated instruction followed by stray text.
    it('throws on `?>` in the data', () => {
      expect(() =>
        serializeProcessingInstruction({
          target: 'epg-cache',
          data: '{"note":"what?>"}',
          position: 'root',
        }),
      ).toThrow(/cannot appear in a processing instruction/);
    });

    it.each([
      ['empty', ''],
      ['whitespace', 'has space'],
      ['a closing angle bracket', 'a>b'],
      ['a question mark', 'a?b'],
      ['a slash', 'a/b'],
      ['an ampersand', 'a&b'],
      ['a quote', 'a"b'],
      ['an equals sign', 'a=b'],
    ])('throws on a target containing %s', (_what, target) => {
      expect(() => serializeProcessingInstruction({ target, data: 'x', position: 'root' })).toThrow(
        /Invalid processing instruction target/,
      );
    });

    it.each(['xml', 'XML', 'Xml'])('throws on the reserved target %s', (target) => {
      expect(() =>
        serializeProcessingInstruction({ target, data: 'version="1.0"', position: 'root' }),
      ).toThrow(/reserved for the XML declaration/);
    });

    it('takes a target that is merely unusual', () => {
      expect(
        serializeProcessingInstruction({
          target: 'xml-stylesheet',
          data: 'href="a"',
          position: 'root',
        }),
      ).toBe('<?xml-stylesheet href="a"?>');
      expect(
        serializeProcessingInstruction({ target: 'epg-cache.v2', data: '{}', position: 'root' }),
      ).toBe('<?epg-cache.v2 {}?>');
    });

    it('carries a `>` that is not part of a `?>` straight through', () => {
      const instruction = {
        target: 'epg-cache',
        data: '{"title":"2 > 1"}',
        position: 'root' as const,
      };
      const xml = `<tv>${serializeProcessingInstruction(instruction)}</tv>`;

      expect(parseXmltvString(xml).processingInstructions).toEqual([instruction]);
    });
  });
});

describe('cancelling', () => {
  /** A document as long as the reader's patience, which is the case that matters. */
  function* endlessXml(): Generator<string> {
    yield '<tv>';

    while (true) {
      yield '<programme start="20260717200000 +0000" channel="c"><title>T</title></programme>';
    }
  }

  const oneProgramme = {
    channel: 'c',
    start: XmltvDate.from(new Date('2026-07-17T20:00:00Z')),
    title: [{ value: 'T' }],
  };

  async function* endlessProgrammes(): AsyncGenerator<typeof oneProgramme> {
    while (true) {
      yield oneProgramme;
      await new Promise((resolve) => setImmediate(resolve));
    }
  }

  it('stops parsing between chunks', async () => {
    const controller = new AbortController();
    let seen = 0;

    await expect(async () => {
      for await (const event of parseXmltvStream(endlessXml(), { signal: controller.signal })) {
        if (event.type === 'programme' && ++seen === 5) {
          controller.abort(new Error('enough'));
        }
      }
    }).rejects.toThrow('enough');

    // Stopped where it was told to, not at the end of a document that has none.
    expect(seen).toBe(5);
  });

  it('leaves no half-written file behind when a file write is cancelled', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'epg-xmltv-cancel-'));
    const file = join(dir, 'guide.xml');
    const controller = new AbortController();
    let written = 0;

    async function* programmes(): AsyncGenerator<typeof oneProgramme> {
      for await (const programme of endlessProgrammes()) {
        // Well past the first batch, so something has reached the disk.
        if (++written === 2_000) {
          controller.abort(new Error('enough'));
        }

        yield programme;
      }
    }

    try {
      await expect(
        writeXmltvToFile(
          file,
          { channels: [], programmes: programmes() },
          {
            signal: controller.signal,
          },
        ),
      ).rejects.toThrow();
      // Half a document is not one, and nothing should come along later and
      // read it as a guide.
      await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('stops a file read part way, at a chunk boundary', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'epg-xmltv-cancel-'));
    const file = join(dir, 'guide.xml');
    const total = 60_000;
    // Several reads' worth: the parser takes 512 KiB at a time.
    await writeFile(
      file,
      `<tv>${'<programme start="20260717200000 +0000" channel="c"><title>T</title></programme>'.repeat(total)}</tv>`,
      'utf8',
    );

    const controller = new AbortController();
    let seen = 0;

    await expect(async () => {
      for await (const event of parseXmltvFile(file, { signal: controller.signal })) {
        if (event.type === 'programme' && ++seen === 10) {
          controller.abort(new Error('enough'));
        }
      }
    }).rejects.toThrow();

    // The chunk in hand is drained before the signal is looked at again — a
    // check per event would sit in the middle of the parser's hot loop — so
    // what cancelling promises is that the rest of the file is never read.
    expect(seen).toBeGreaterThan(10);
    expect(seen).toBeLessThan(total);
    await rm(dir, { recursive: true, force: true });
  });

  it('stops writing between elements', async () => {
    const controller = new AbortController();
    let chunks = 0;

    await expect(async () => {
      for await (const _chunk of writeXmltvStream(
        { channels: [], programmes: endlessProgrammes() },
        { signal: controller.signal, highWaterMark: 64 },
      )) {
        if (++chunks === 3) {
          controller.abort(new Error('enough'));
        }
      }
    }).rejects.toThrow('enough');

    expect(chunks).toBe(3);
  });

  it('destroys a parse Transform, as any stream does with a signal', async () => {
    const controller = new AbortController();
    const parser = new XmltvParseStream({ signal: controller.signal });

    controller.abort(new Error('enough'));
    await new Promise((resolve) => parser.once('close', resolve));

    expect(parser.destroyed).toBe(true);
  });

  it('destroys a serialize Transform the same way', async () => {
    const controller = new AbortController();
    const writer = new XmltvSerializeStream({ signal: controller.signal });
    const failed = new Promise<Error>((resolve) => writer.once('error', resolve));

    controller.abort(new Error('enough'));

    // Node's own shape for this: an AbortError carrying the reason as cause.
    await expect(failed).resolves.toMatchObject({
      name: 'AbortError',
      cause: { message: 'enough' },
    });
  });
});

describe('parseXmltvStream', () => {
  it('throws when the root element is not <tv>', async () => {
    const xml =
      '<guide><programme start="20260717200000 +0000" channel="c">' +
      '<title>T</title></programme></guide>';

    for (const chunkSize of [3, xml.length]) {
      await expect(async () => {
        for await (const _event of parseXmltvStream(rechunk(xml, chunkSize))) {
          // drain
        }
      }).rejects.toThrow(/expected root element <tv>, found <guide>/);
    }
  });

  it('throws if no root element appears within the first megabyte', async () => {
    const filler = ' '.repeat(1_048_577);

    await expect(async () => {
      for await (const _event of parseXmltvStream([filler])) {
        // drain
      }
    }).rejects.toThrow(/No root element/);
  });

  it('honours a custom rootScanLimit', () => {
    const headless = ' '.repeat(500);

    // Below the custom limit: no root, but no throw either — just empty.
    const doc = parseXmltvString(headless, { rootScanLimit: 1000 });
    expect(doc.channels).toEqual([]);
    expect(doc.programmes).toEqual([]);

    // Above it: give up with a message reporting the configured limit.
    expect(() => parseXmltvString(headless, { rootScanLimit: 100 })).toThrow(
      /No root element found within the first 100 characters/,
    );
  });

  it('round-trips a rich document across awkward chunk boundaries', async () => {
    const simple: XmltvProgramme = {
      channel: 'two.example.tv',
      start: XmltvDate.parse('20260718060000 +0000'),
      title: [{ value: 'Ráno' }],
    };

    const xml = await collect(
      writeXmltvStream({
        meta: {
          generatorInfoName: 'epg-tools',
          date: XmltvDate.parse('20260717000000 +0000'),
        },
        channels,
        programmes: [maximalProgramme, simple],
      }),
    );

    for (const chunkSize of [1, 7, 64, xml.length]) {
      const events = await parseAll(xml, chunkSize);

      expect(events[0]).toEqual({
        type: 'meta',
        value: { generatorInfoName: 'epg-tools', date: XmltvDate.parse('20260717000000 +0000') },
      });

      const parsedChannels = events.filter((e) => e.type === 'channel').map((e) => e.value);
      const parsedProgrammes = events.filter((e) => e.type === 'programme').map((e) => e.value);

      expect(parsedChannels).toEqual(channels);
      expect(parsedProgrammes).toEqual([maximalProgramme, simple]);
    }
  });

  it('accepts byte chunks split inside multi-byte characters', async () => {
    const xml = await collect(
      writeXmltvStream({
        channels: [channels[0]!],
        programmes: [maximalProgramme],
      }),
    );
    const bytes = new TextEncoder().encode(xml);

    function* byteChunks(): Generator<Uint8Array> {
      for (let i = 0; i < bytes.length; i += 5) {
        yield bytes.slice(i, i + 5);
      }
    }

    const events: XmltvParseEvent[] = [];

    for await (const event of parseXmltvStream(byteChunks())) {
      events.push(event);
    }

    const programme = events.find((e) => e.type === 'programme')?.value as XmltvProgramme;
    expect(programme.title).toEqual(maximalProgramme.title);
    expect(programme.desc).toEqual(maximalProgramme.desc);
  });

  it('decodes entities and numeric references', async () => {
    const xml =
      '<tv><programme start="20260717200000 +0000" channel="c">' +
      '<title>Caf&#233; &amp; Bar &#x1F37A;</title></programme></tv>';
    const events = await parseAll(xml, 3);
    const programme = events.find((e) => e.type === 'programme')?.value as XmltvProgramme;
    expect(programme.title[0]!.value).toBe('Café & Bar 🍺');
  });

  it('handles CDATA sections', async () => {
    const xml =
      '<tv><programme start="20260717200000 +0000" channel="c">' +
      '<title><![CDATA[5 < 6 & 7 > 2]]></title></programme></tv>';
    const events = await parseAll(xml);
    const programme = events.find((e) => e.type === 'programme')?.value as XmltvProgramme;
    expect(programme.title[0]!.value).toBe('5 < 6 & 7 > 2');
  });

  it('skips comments; unknown elements are preserved as extras', async () => {
    const xml =
      '<?xml version="1.0"?><!DOCTYPE tv SYSTEM "xmltv.dtd">' +
      '<tv><!-- a <comment> with tags -->' +
      '<channel id="c"><display-name>C</display-name></channel>' +
      '<programme start="20260717200000 +0000" channel="c">' +
      '<title>T</title>' +
      '<video><present>yes</present><aspect>16:9</aspect></video>' +
      '<mystery-element attr="1"><nested/></mystery-element>' +
      '</programme></tv>';
    const events = await parseAll(xml);
    const programme = events.find((e) => e.type === 'programme')?.value as XmltvProgramme;
    expect(programme).toEqual({
      channel: 'c',
      start: XmltvDate.parse('20260717200000 +0000'),
      title: [{ value: 'T' }],
      video: { present: true, aspect: '16:9' },
      extra: [
        { name: 'mystery-element', attributes: { attr: '1' }, children: [{ name: 'nested' }] },
      ],
    });
  });

  describe('provider extensions (tvheadend-style)', () => {
    const extended: XmltvProgramme = {
      channel: 'one.example.tv',
      start: XmltvDate.parse('20260717203000 +0000'),
      title: [{ value: 'Show' }],
      category: [{ value: 'Dokumentárny film', lang: 'sk', extraAttributes: { eit: '0x23' } }],
      extraAttributes: { uniqueID: 'ev-123456' },
      extra: [
        { name: 'live' },
        {
          name: 'crid',
          children: [
            { name: 'series', value: 'crid://example.tv/series/9' },
            { name: 'episode', value: 'crid://example.tv/ep/9x04' },
          ],
        },
      ],
    };

    const extendedChannel: XmltvChannel = {
      id: 'one.example.tv',
      displayName: [{ value: 'One' }],
      extraAttributes: { provider: 'antik' },
      extra: [{ name: 'lcn', value: '12' }],
    };

    it('serializes extension attributes and elements', () => {
      const programmeXml = serializeProgramme(extended);
      expect(programmeXml).toContain('uniqueID="ev-123456"');
      expect(programmeXml).toContain('<category lang="sk" eit="0x23">Dokumentárny film</category>');
      expect(programmeXml).toContain('<live/>');
      expect(programmeXml).toContain(
        '<crid><series>crid://example.tv/series/9</series><episode>crid://example.tv/ep/9x04</episode></crid>',
      );

      const channelXml = serializeChannel(extendedChannel);
      expect(channelXml).toContain('<channel id="one.example.tv" provider="antik">');
      expect(channelXml).toContain('<lcn>12</lcn>');
    });

    it('captures unknown children inside <video>/<audio> as extra and round-trips them', () => {
      const xml =
        '<tv><programme start="20260717200000 +0000" channel="c">' +
        '<title>T</title>' +
        '<video><present>yes</present><aspect>16:9</aspect><hdr>dolby-vision</hdr></video>' +
        '<audio><stereo>surround</stereo><codec system="x">eac3</codec></audio>' +
        '</programme></tv>';
      const doc = parseXmltvString(xml);
      const programme = doc.programmes[0]!;

      expect(doc.warnings).toEqual([]);
      expect(programme.video).toEqual({
        present: true,
        aspect: '16:9',
        extra: [{ name: 'hdr', value: 'dolby-vision' }],
      });
      expect(programme.audio).toEqual({
        stereo: 'surround',
        extra: [{ name: 'codec', attributes: { system: 'x' }, value: 'eac3' }],
      });

      // The captured extras survive a serialize + parse round-trip.
      const reparsed = parseXmltvString(`<tv>${serializeProgramme(programme)}</tv>`);
      expect(reparsed.warnings).toEqual([]);
      expect(reparsed.programmes[0]).toEqual(programme);
    });

    it('captures unknown children in rating/subtitles/credits/person as extra and round-trips', () => {
      const xml =
        '<tv><programme start="20260717200000 +0000" channel="c">' +
        '<title>T</title>' +
        // <director> is mixed content, so a provider extension child is preserved;
        // <award> is not a credit role, so it is kept on credits.extra.
        '<credits><director>Jane<medal>gold</medal></director><award>Emmy</award></credits>' +
        '<rating system="MPAA"><value>PG</value><note>mild</note></rating>' +
        '<subtitles type="teletext"><page>888</page></subtitles>' +
        '</programme></tv>';
      const doc = parseXmltvString(xml);
      const programme = doc.programmes[0]!;

      expect(doc.warnings).toEqual([]);
      expect(programme.credits).toEqual({
        director: [{ value: 'Jane', extra: [{ name: 'medal', value: 'gold' }] }],
        extra: [{ name: 'award', value: 'Emmy' }],
      });
      expect(programme.rating).toEqual([
        { system: 'MPAA', value: 'PG', extra: [{ name: 'note', value: 'mild' }] },
      ]);
      expect(programme.subtitles).toEqual([
        { type: 'teletext', extra: [{ name: 'page', value: '888' }] },
      ]);

      const reparsed = parseXmltvString(`<tv>${serializeProgramme(programme)}</tv>`);
      expect(reparsed.warnings).toEqual([]);
      expect(reparsed.programmes[0]).toEqual(programme);
    });

    it('tolerates processing instructions inside extension and credit elements', async () => {
      const xml =
        '<tv><programme start="20260717200000 +0000" channel="c">' +
        '<title>T</title>' +
        '<credits><director><?pi ignore?>Jana Novak</director></credits>' +
        '<mystery><?php echo "x"; ?>value</mystery>' +
        '</programme></tv>';
      const events = await parseAll(xml);
      const programme = events.find((e) => e.type === 'programme')?.value as XmltvProgramme;

      expect(programme.credits).toEqual({ director: ['Jana Novak'] });
      expect(programme.extra).toEqual([{ name: 'mystery', value: 'value' }]);
    });

    it('drops an attribute literally named __proto__ and warns, instead of storing it', async () => {
      // There is no legitimate XMLTV use for this name, and a plain
      // `obj[name] = value` assignment would silently divert to the
      // prototype accessor rather than creating a normal data property —
      // so it's rejected outright rather than special-cased through every
      // consumer of extraAttributes.
      const xml =
        '<tv><programme start="20260717200000 +0000" channel="c" __proto__="evil">' +
        '<title>T</title></programme></tv>';
      const events = await parseAll(xml);
      const programme = events.find((e) => e.type === 'programme')?.value as XmltvProgramme;
      const warnings = events.filter((e) => e.type === 'warning').map((e) => e.value);

      expect(programme.extraAttributes).toBeUndefined();
      expect(warnings).toEqual([
        {
          code: 'invalid-attribute',
          message: 'attribute name "__proto__" is not supported and was dropped',
          line: 1,
          // anchored at the offending attribute, not the enclosing tag's '<'.
          col: xml.indexOf('__proto__') + 1,
        },
      ]);
      // Object.prototype must be untouched.
      expect(({} as Record<string, unknown>).evil).toBeUndefined();

      const out = serializeProgramme(programme);
      expect(out).not.toContain('__proto__');
    });

    it('parses extension elements named like HTML void tags (link, meta, img)', async () => {
      // txml's default selfClosingTags treats these names as childless (HTML
      // behavior) and then throws on their close tags — must be disabled.
      const xml =
        '<tv><programme start="20260717200000 +0000" channel="c">' +
        '<title>T</title>' +
        '<link>https://example.tv/more</link>' +
        '<meta name="provider">antik</meta>' +
        '<img>https://example.tv/x.jpg</img>' +
        '</programme></tv>';
      const events = await parseAll(xml);
      const programme = events.find((e) => e.type === 'programme')?.value as XmltvProgramme;

      expect(programme.extra).toEqual([
        { name: 'link', value: 'https://example.tv/more' },
        { name: 'meta', attributes: { name: 'provider' }, value: 'antik' },
        { name: 'img', value: 'https://example.tv/x.jpg' },
      ]);
    });

    it('round-trips extension attributes on every element type', async () => {
      const deep: XmltvProgramme = {
        channel: 'one.example.tv',
        start: XmltvDate.parse('20260717203000 +0000'),
        title: [{ value: 'Deep' }],
        credits: {
          director: [{ value: 'Dir', extraAttributes: { imdb: 'nm1' } }],
          actor: [{ value: 'Act', role: 'lead', extraAttributes: { imdb: 'nm2' } }],
        },
        length: { units: 'minutes', value: 90, extraAttributes: { approx: 'yes' } },
        icon: [{ src: 'https://x.tv/i.png', extraAttributes: { shape: 'wide' } }],
        url: [{ value: 'https://x.tv/p', system: 'tvdb', extraAttributes: { rel: 'canonical' } }],
        episodeNum: [{ system: 'xmltv_ns', value: '0.1.', extraAttributes: { total: '10' } }],
        video: { aspect: '16:9', extraAttributes: { codec: 'h265' } },
        audio: { stereo: 'stereo', extraAttributes: { lang: 'sk' } },
        previouslyShown: { channel: 'one.example.tv', extraAttributes: { count: '2' } },
        subtitles: [{ type: 'teletext', extraAttributes: { page: '888' } }],
        rating: [{ system: 'VCHIP', value: 'TV-PG', extraAttributes: { advisory: 'V' } }],
        starRating: [{ value: '8/10', extraAttributes: { votes: '1234' } }],
        review: [{ type: 'text', value: 'Good', extraAttributes: { stars: '4' } }],
        image: [{ value: 'https://x.tv/p.jpg', type: 'poster', extraAttributes: { dpi: '300' } }],
      };

      const xml = await collect(
        writeXmltvStream({
          meta: { generatorInfoName: 'g', extraAttributes: { 'provider-id': 'antik' } },
          channels: [{ id: 'one.example.tv', displayName: [{ value: 'One' }] }],
          programmes: [deep],
        }),
      );

      expect(xml).toContain('provider-id="antik"');
      expect(xml).toContain('<icon src="https://x.tv/i.png" shape="wide"/>');
      expect(xml).toContain('<video codec="h265">');

      for (const chunkSize of [7, xml.length]) {
        const events = await parseAll(xml, chunkSize);
        const meta = events.find((e) => e.type === 'meta')?.value;
        expect(meta).toEqual({
          generatorInfoName: 'g',
          extraAttributes: { 'provider-id': 'antik' },
        });
        expect(events.find((e) => e.type === 'programme')?.value).toEqual(deep);
        expect(events.filter((e) => e.type === 'warning')).toEqual([]);
      }
    });

    it('round-trips extensions through serialize and chunked parse', async () => {
      const xml = await collect(
        writeXmltvStream({
          channels: [extendedChannel],
          programmes: [extended],
        }),
      );

      for (const chunkSize of [5, xml.length]) {
        const events = await parseAll(xml, chunkSize);
        expect(events.find((e) => e.type === 'channel')?.value).toEqual(extendedChannel);
        expect(events.find((e) => e.type === 'programme')?.value).toEqual(extended);
      }
    });
  });

  it('parses attributes with single quotes and entities', async () => {
    const xml = `<tv><channel id='a&amp;b'><display-name lang='sk'>A &amp; B</display-name></channel></tv>`;
    const events = await parseAll(xml);
    const channel = events.find((e) => e.type === 'channel')?.value as XmltvChannel;
    expect(channel.id).toBe('a&b');
    expect(channel.displayName).toEqual([{ value: 'A & B', lang: 'sk' }]);
  });

  it('detects self-close after an unquoted attribute value (no space before />)', async () => {
    // Tolerated malformed input: unquoted value immediately followed by `/>`.
    // The `/` must close the tag, not be swallowed into the URL — otherwise
    // <icon> stays "open" and eats the rest of the document.
    const xml =
      '<tv><programme start="20260717200000 +0000" channel="c"><title>T</title>' +
      '<icon src=http://foo.com/a/b.jpg/></programme></tv>';

    for (const chunkSize of [1, 8, 16, xml.length]) {
      const events = await parseAll(xml, chunkSize);
      const programme = events.find((e) => e.type === 'programme')?.value as XmltvProgramme;
      const warnings = events.filter((e) => e.type === 'warning');

      // Slashes inside the unquoted URL are preserved; only the self-close
      // slash terminates the value.
      expect(programme.icon).toEqual([{ src: 'http://foo.com/a/b.jpg' }]);
      expect(warnings).toEqual([]);
    }
  });
});

describe('parseXmltvString', () => {
  it('collects meta/channels/programmes/warnings into one document', async () => {
    const xml = await collect(
      writeXmltvStream({
        meta: { generatorInfoName: 'epg-tools' },
        channels,
        programmes: [maximalProgramme],
      }),
    );

    const doc = parseXmltvString(xml);

    expect(doc.meta).toEqual({ generatorInfoName: 'epg-tools' });
    expect(doc.channels).toEqual(channels);
    expect(doc.programmes).toEqual([maximalProgramme]);
    expect(doc.warnings).toEqual([]);
  });

  it('surfaces warnings instead of silently dropping them', () => {
    const xml =
      '<tv><programme start="garbage" channel="c"><title>Bad</title></programme>' +
      '<programme start="20260717200000 +0000" channel="c"><title>Good</title></programme></tv>';

    const doc = parseXmltvString(xml);

    expect(doc.programmes).toHaveLength(1);
    expect(doc.programmes[0]!.title).toEqual([{ value: 'Good' }]);
    expect(doc.warnings).toHaveLength(1);
    expect(doc.warnings[0]!.code).toBe('invalid-programme');
  });

  it('defaults meta to an empty object for a document with no <tv> attributes', () => {
    const doc = parseXmltvString('<tv></tv>');

    expect(doc.meta).toEqual({});
    expect(doc.channels).toEqual([]);
    expect(doc.programmes).toEqual([]);
  });

  it('drops channels/programmes missing their required id by default', () => {
    const xml =
      '<tv><channel><display-name>Only</display-name></channel>' +
      '<programme start="20260717200000 +0000"><title>A</title></programme></tv>';

    const doc = parseXmltvString(xml);

    expect(doc.channels).toEqual([]);
    expect(doc.programmes).toEqual([]);
    expect(doc.warnings.map((w) => w.code)).toEqual(['invalid-element', 'invalid-programme']);
  });

  it('keeps them with empty id/channel when tolerateMissingId is set', () => {
    // A single-channel feed that omits the id/channel reference everywhere;
    // the merge layer can later attach everything to the one known channel.
    const xml =
      '<tv><channel><display-name>Only Channel</display-name></channel>' +
      '<programme start="20260717200000 +0000"><title>A</title></programme>' +
      '<programme start="20260717210000 +0000"><title>B</title></programme></tv>';

    const doc = parseXmltvString(xml, { tolerateMissingId: true });

    expect(doc.warnings).toEqual([]);
    expect(doc.channels).toEqual([{ id: '', displayName: [{ value: 'Only Channel' }] }]);
    expect(doc.programmes).toEqual([
      { channel: '', start: XmltvDate.parse('20260717200000 +0000'), title: [{ value: 'A' }] },
      { channel: '', start: XmltvDate.parse('20260717210000 +0000'), title: [{ value: 'B' }] },
    ]);
  });

  it('still drops a programme with no start even under tolerateMissingId', () => {
    // The option governs the id/channel key only — `start` stays required.
    const xml = '<tv><programme channel="c"><title>A</title></programme></tv>';

    const doc = parseXmltvString(xml, { tolerateMissingId: true });

    expect(doc.programmes).toEqual([]);
    expect(doc.warnings.map((w) => w.code)).toEqual(['invalid-programme']);
  });
});

describe('parsing only some channels', () => {
  const at = (hour: number): string => `202607172${hour}0000 +0000`;
  const document =
    '<tv>' +
    '<channel id="a"><display-name>A</display-name></channel>' +
    '<channel id="b"><display-name>B</display-name></channel>' +
    `<programme start="${at(0)}" channel="a"><title>A1</title></programme>` +
    `<programme start="${at(1)}" channel="b"><title lang="en">B1</title><desc>x</desc></programme>` +
    `<programme start="${at(2)}" channel="b"/>` +
    `<programme start="${at(3)}" channel="a"><title>A2</title></programme>` +
    '</tv>';

  /** Every event, read in small chunks so a skip meets a chunk boundary mid-element. */
  async function streamed(xml: string, channels: ReadonlySet<string>): Promise<XmltvParseEvent[]> {
    const events: XmltvParseEvent[] = [];

    for await (const event of parseXmltvStream(rechunk(xml, 7), { channels })) {
      events.push(event);
    }

    return events;
  }

  it('builds nothing of the channels it was not asked for', () => {
    const doc = parseXmltvString(document, { channels: new Set(['a']) });

    expect(doc.channels.map((channel) => channel.id)).toEqual(['a']);
    expect(doc.programmes.map((programme) => programme.title[0]!.value)).toEqual(['A1', 'A2']);
    expect(doc.warnings).toEqual([]);
  });

  it('takes a predicate as well as a set', () => {
    const doc = parseXmltvString(document, { channels: (id) => id === 'b' });

    expect(doc.channels.map((channel) => channel.id)).toEqual(['b']);
    // The self-closing one comes through with no title, as it would without the
    // option: a kept channel is parsed exactly as it always was.
    expect(doc.programmes.map((programme) => programme.title[0]?.value)).toEqual(['B1', undefined]);
  });

  it('reads the same in chunks as whole, whatever a chunk boundary cuts', async () => {
    const whole = parseXmltvString(document, { channels: new Set(['a']) });
    const events = await streamed(document, new Set(['a']));

    expect(
      events.filter((event) => event.type === 'programme').map((event) => event.value),
    ).toEqual(whole.programmes);
    expect(events.filter((event) => event.type === 'warning')).toEqual([]);
  });

  it('says nothing about what it stepped over, and still speaks for what it kept', () => {
    const xml =
      '<tv>' +
      // A bad stop, a duplicated attribute and markup inside a text element:
      // each a warning on a kept channel, and none of anybody's business here.
      `<programme start="${at(0)}" stop="soon" channel="b" channel="c">` +
      '<title>B<b>old</b></title></programme>' +
      `<programme start="${at(1)}" stop="soon" channel="a"><title>A</title></programme>` +
      '</tv>';

    const doc = parseXmltvString(xml, { channels: new Set(['a']) });

    expect(doc.programmes.map((programme) => programme.title[0]!.value)).toEqual(['A']);
    expect(doc.warnings.map((warning) => warning.code)).toEqual(['invalid-attribute']);
  });

  it('is not fooled by a close tag inside a comment or CDATA it steps over', async () => {
    const xml =
      '<tv>' +
      `<programme start="${at(0)}" channel="b"><!-- </programme> -->` +
      '<desc><![CDATA[ </programme> ]]></desc></programme>' +
      `<programme start="${at(1)}" channel="a"><title>A</title></programme>` +
      '</tv>';

    expect(parseXmltvString(xml, { channels: new Set(['a']) }).programmes).toHaveLength(1);

    const events = await streamed(xml, new Set(['a']));

    expect(events.filter((event) => event.type === 'programme')).toHaveLength(1);
    expect(events.filter((event) => event.type === 'warning')).toEqual([]);
  });

  it('leaves an element naming no channel to the usual handling', () => {
    const xml = `<tv><programme start="${at(0)}"><title>X</title></programme></tv>`;

    // Dropped with its warning, as without the option.
    expect(parseXmltvString(xml, { channels: new Set(['a']) }).warnings).toHaveLength(1);

    // Kept by `tolerateMissingId`, it is asked about as `""` like any other id.
    expect(
      parseXmltvString(xml, { channels: new Set(['a']), tolerateMissingId: true }).programmes,
    ).toEqual([]);
    expect(
      parseXmltvString(xml, { channels: new Set(['']), tolerateMissingId: true }).programmes,
    ).toHaveLength(1);
  });
});

describe('real-world fixture (epg-parser basic.xml)', () => {
  async function loadFixture(): Promise<string> {
    return readFile(join(import.meta.dirname, 'fixtures', 'epg-parser-basic.xml'), 'utf8');
  }

  it('parses a real multi-channel guide, whole and chunked, identically', async () => {
    const xml = await loadFixture();
    const whole = parseXmltvString(xml);

    // Also stream it in tiny chunks — the result must be identical.
    const streamed: XmltvParseEvent[] = await parseAll(xml, 13);
    const chunkedChannels = streamed.filter((e) => e.type === 'channel').map((e) => e.value);
    const chunkedProgrammes = streamed.filter((e) => e.type === 'programme').map((e) => e.value);

    expect(whole.warnings).toEqual([]);
    expect(streamed.filter((e) => e.type === 'warning')).toEqual([]);
    expect(chunkedChannels).toEqual(whole.channels);
    expect(chunkedProgrammes).toEqual(whole.programmes);

    // Multi-line root tag: attributes spanning newlines still parse.
    expect(whole.meta).toEqual({
      date: XmltvDate.parse('20220401000000 +0000'),
      sourceInfoName: 'example',
      sourceInfoUrl: 'example.com',
      sourceDataUrl: 'example.com/a',
      generatorInfoName: 'Example Generator',
      generatorInfoUrl: 'https://example.com',
    });
  });

  it('parses the rich channel in full, plus a minimal display-name-only one', async () => {
    const { channels } = parseXmltvString(await loadFixture());

    expect(channels).toHaveLength(2);
    // The fully-populated channel (identical to the example in epg-parser's README).
    expect(channels[0]).toEqual({
      id: 'I10436.labs.zap2it.com',
      displayName: [
        { value: '13 KERA', lang: 'fr' },
        { value: '13', lang: 'ar' },
      ],
      icon: [{ src: 'https://example.com/channel_one_icon.jpg', width: 100, height: 100 }],
      url: [
        { value: 'https://example.com/channel_one', system: 'example' },
        { value: 'https://example.com/channel_one_alternate', system: 'other_system' },
      ],
      extra: [{ name: 'lcn', value: '36' }],
    });
    // A channel with nothing but a bare display-name.
    expect(channels[1]).toEqual({
      id: 'I10759.labs.zap2it.com',
      displayName: [{ value: '11 KTVT' }],
    });
  });

  it('parses every DTD field of the rich programme', async () => {
    const { programmes } = parseXmltvString(await loadFixture());

    // Exhaustive assertion over the fully-populated programme — this is the
    // same document epg-parser documents in its README, so it doubles as a
    // real-world compatibility check.
    expect(programmes[0]).toEqual({
      channel: 'I10436.labs.zap2it.com',
      start: XmltvDate.parse('20080715003000 -0600'),
      stop: XmltvDate.parse('20080715010000 -0600'),
      title: [{ value: 'NOW on PBS', lang: 'en' }],
      subTitle: [{ value: 'Pilot', lang: 'en' }],
      desc: [
        {
          value:
            "Jordan's Queen Rania has made job creation a priority to help curb the staggering unemployment rates among youths in the Middle East.",
          lang: 'en',
        },
      ],
      date: XmltvDate.parse('20080711'),
      category: [
        { value: 'Newsmagazine', lang: 'en' },
        { value: 'Interview', lang: 'en' },
      ],
      keyword: [
        { value: 'physical-comedy', lang: 'en' },
        { value: 'romantic', lang: 'en' },
      ],
      language: { value: 'English' },
      origLanguage: { value: 'French', lang: 'en' },
      length: { units: 'minutes', value: 60 },
      url: [
        { value: 'https://example.com/programme_one', system: 'imdb' },
        'https://example.com/programme_one_2',
      ],
      country: [{ value: 'US' }],
      episodeNum: [
        { system: 'dd_progid', value: 'EP01006886.0028' },
        { system: 'onscreen', value: '427' },
      ],
      video: { present: true, colour: false, aspect: '16:9', quality: 'HDTV' },
      audio: { present: true, stereo: 'Dolby Digital' },
      previouslyShown: { start: XmltvDate.parse('20080711000000'), channel: 'channel-two.tv' },
      premiere: { value: 'First time on British TV' },
      lastChance: { value: 'Last time on this channel', lang: 'en' },
      new: true,
      subtitles: [
        { type: 'teletext', language: { value: 'English' } },
        { type: 'onscreen', language: { value: 'Spanish', lang: 'en' } },
      ],
      rating: [
        { system: 'BBFC', value: '15' },
        { system: 'MPAA', value: 'NC-17', icon: [{ src: 'NC-17_symbol.png' }] },
      ],
      starRating: [
        { system: 'TV Guide', value: '4/5', icon: [{ src: 'stars.png' }] },
        { system: 'IMDB', value: '8/10' },
      ],
      review: [
        {
          type: 'text',
          source: 'Rotten Tomatoes',
          reviewer: 'Joe Bloggs',
          lang: 'en',
          value: 'This is a fantastic show!',
        },
        {
          type: 'text',
          source: 'IDMB',
          reviewer: 'Jane Doe',
          lang: 'en',
          value: 'I love this show!',
        },
        {
          type: 'url',
          source: 'Rotten Tomatoes',
          reviewer: 'Joe Bloggs',
          lang: 'en',
          value: 'https://example.com/programme_one_review',
        },
      ],
      image: [
        {
          type: 'poster',
          size: '1',
          orient: 'P',
          system: 'tvdb',
          value: 'https://tvdb.com/programme_one_poster_1.jpg',
        },
        {
          type: 'poster',
          size: '2',
          orient: 'P',
          system: 'tmdb',
          value: 'https://tmdb.com/programme_one_poster_2.jpg',
        },
        {
          type: 'backdrop',
          size: '3',
          orient: 'L',
          system: 'tvdb',
          value: 'https://tvdb.com/programme_one_backdrop_3.jpg',
        },
        {
          type: 'backdrop',
          size: '3',
          orient: 'L',
          system: 'tmdb',
          value: 'https://tmdb.com/programme_one_backdrop_3.jpg',
        },
      ],
      credits: {
        actor: [
          { value: '' },
          { value: 'David Thompson', role: 'Walter Johnson' },
          {
            value: 'Ryan Lee',
            role: 'Karl James',
            guest: true,
            image: [{ type: 'person', value: 'https://example.com/xxx.jpg' }],
            url: [{ value: 'https://example.com/person/204', system: 'moviedb' }],
          },
        ],
        director: ['Bart Eskander'],
        producer: ['Roger Dobkowitz'],
        presenter: ['Drew Carey'],
      },
      icon: [
        {
          src: 'http://imageswoapi.whatsonindia.com/WhatsOnTV/images/ProgramImages/xlarge/38B4DE4E9A7132257749051B6C8B4F699DB264F4V.jpg',
          width: 100,
          height: 100,
        },
      ],
    });
  });

  it('keeps a valid-timeslot programme that has no <title> (title+ is not enforced)', async () => {
    const { programmes } = parseXmltvString(await loadFixture());

    expect(programmes).toHaveLength(2);

    // The empty <programme></programme>: start/stop/channel are enough to keep
    // it, with an empty title array. (DTD requires title+, but a bare timeslot
    // is still useful, so it is kept rather than dropped or warned about.)
    expect(programmes[1]).toEqual({
      channel: 'I10759.labs.zap2it.com',
      start: XmltvDate.parse('20080715010000 -0600'),
      stop: XmltvDate.parse('20080715023000 -0600'),
      title: [],
    });
  });
});

describe('degenerate and empty inputs', () => {
  it.each([
    ['empty string', ''],
    ['whitespace only', '   \n\t  '],
    ['xml declaration only', '<?xml version="1.0" encoding="UTF-8"?>'],
    ['comment only', '<!-- nothing here -->'],
    ['doctype only', '<!DOCTYPE tv SYSTEM "xmltv.dtd">'],
    ['empty root', '<tv></tv>'],
    ['self-closing root', '<tv/>'],
  ])('yields an empty document without warnings or throwing: %s', (_label, xml) => {
    const doc = parseXmltvString(xml);

    expect(doc).toEqual({
      meta: {},
      processingInstructions: [],
      channels: [],
      programmes: [],
      warnings: [],
    });
  });

  it('throws only when the root <tv> is the wrong element, not when it is merely absent', async () => {
    // Absent root (only preamble) → empty, no throw.
    expect(parseXmltvString('<?xml version="1.0"?><!-- x -->').programmes).toEqual([]);

    // Present but wrong → throws.
    await expect(async () => {
      for await (const _e of parseXmltvStream(['<guide></guide>'])) {
        /* drain */
      }
    }).rejects.toThrow(/expected root element <tv>/);
  });
});

describe('node stream transforms', () => {
  it('XmltvParseStream parses a byte stream into events, bytes split anywhere', async () => {
    const xml = await readFile(join(import.meta.dirname, 'fixtures', 'epg-parser-basic.xml'));
    // Tiny 5-byte Buffer chunks exercise chunk-boundary handling through the pipe.
    const chunks: Buffer[] = [];
    for (let i = 0; i < xml.length; i += 5) {
      chunks.push(xml.subarray(i, i + 5));
    }

    const events: XmltvParseEvent[] = [];
    const parse = new XmltvParseStream();
    Readable.from(chunks).pipe(parse);
    for await (const event of parse) {
      events.push(event);
    }

    const expected = parseXmltvString(xml.toString('utf8'));
    // Object-mode readable emits meta/channel/programme (and warning) as data.
    expect(events.filter((e) => e.type === 'channel').map((e) => e.value)).toEqual(
      expected.channels,
    );
    expect(events.filter((e) => e.type === 'programme').map((e) => e.value)).toEqual(
      expected.programmes,
    );
    expect(events.filter((e) => e.type === 'warning')).toEqual([]);
  });

  it('XmltvParseStream surfaces a scanner throw as a stream error', async () => {
    const parse = new XmltvParseStream();
    Readable.from(['<guide></guide>']).pipe(parse);

    await expect(async () => {
      for await (const _event of parse) {
        // drain
      }
    }).rejects.toThrow(/expected root element <tv>/);
  });

  it('XmltvSerializeStream serializes a tagged {type,value} event stream and round-trips', async () => {
    const meta = { generatorInfoName: 'epg-tools' };
    const items: XmltvParseEvent[] = [
      { type: 'meta', value: meta },
      ...channels.map((value): XmltvParseEvent => ({ type: 'channel', value })),
      { type: 'programme', value: maximalProgramme },
    ];

    const serialize = new XmltvSerializeStream();
    Readable.from(items).pipe(serialize);
    let xml = '';
    for await (const chunk of serialize) {
      xml += chunk;
    }

    expect(xml).not.toContain('\n'); // compact by default
    const doc = parseXmltvString(xml);
    expect(doc.meta).toEqual(meta); // meta event set the root attributes
    expect(doc.channels).toEqual(channels);
    expect(doc.programmes).toEqual([maximalProgramme]);
    expect(doc.warnings).toEqual([]);
  });

  it('batches streaming output by highWaterMark', async () => {
    const input = { channels, programmes: [maximalProgramme] };

    // writeXmltvStream yields discrete chunks: a huge highWaterMark accumulates
    // everything into one, a tiny one yields per element.
    const bigChunks: string[] = [];
    for await (const chunk of writeXmltvStream(input, { highWaterMark: 10_000_000 })) {
      bigChunks.push(chunk);
    }

    const smallChunks: string[] = [];
    for await (const chunk of writeXmltvStream(input, { highWaterMark: 1 })) {
      smallChunks.push(chunk);
    }

    expect(bigChunks).toHaveLength(1);
    expect(smallChunks.length).toBeGreaterThan(1);
    expect(smallChunks.join('')).toBe(bigChunks.join('')); // same bytes either way

    // For the Transform, the batch size IS its readable buffer size.
    expect(new XmltvSerializeStream({ highWaterMark: 4096 }).readableHighWaterMark).toBe(4096);
  });

  it('merges a meta event with constructor meta, constructor winning per field', async () => {
    const serialize = new XmltvSerializeStream({ meta: { generatorInfoName: 'override' } });
    Readable.from([
      { type: 'meta', value: { generatorInfoName: 'from-event', sourceInfoName: 'The Source' } },
      { type: 'channel', value: channels[0]! },
    ]).pipe(serialize);

    const xml = await collect(serialize);

    // Event supplies sourceInfoName; constructor overrides generatorInfoName.
    expect(parseXmltvString(xml).meta).toEqual({
      generatorInfoName: 'override',
      sourceInfoName: 'The Source',
    });
  });

  it('errors on a meta event that arrives after the header is written', async () => {
    const serialize = new XmltvSerializeStream();
    Readable.from([
      { type: 'channel', value: channels[0]! }, // header written here
      { type: 'meta', value: { generatorInfoName: 'too-late' } },
    ]).pipe(serialize);

    await expect(collect(serialize)).rejects.toThrow(/meta event must precede/);
  });

  it('errors on an unrecognized event type rather than stalling', async () => {
    const serialize = new XmltvSerializeStream();
    Readable.from([{ type: 'nonsense', value: {} }]).pipe(serialize);

    await expect(collect(serialize)).rejects.toThrow(/unexpected event type "nonsense"/);
  });

  it('XmltvSerializeStream re-emits a warning event (typed) instead of writing it to the output', async () => {
    const warning: XmltvWarning = {
      code: 'invalid-programme',
      message: 'dropped',
      line: 3,
      col: 5,
    };
    // The listener parameter is typed as XmltvWarning, so `.code` is checked at compile time.
    const seen: XmltvWarning[] = [];

    const serialize = new XmltvSerializeStream();
    serialize.on('warning', (w) => seen.push(w));
    Readable.from([
      { type: 'warning', value: warning },
      { type: 'channel', value: channels[0]! },
    ]).pipe(serialize);

    let xml = '';
    for await (const chunk of serialize) {
      xml += chunk;
    }

    expect(seen).toEqual([warning]);
    expect(seen[0]!.code).toBe('invalid-programme');
    expect(xml).not.toContain('invalid-programme'); // warning stayed out of the XML
    expect(parseXmltvString(xml).channels).toEqual([channels[0]]);
  });

  it('errors the stream on a held instruction it cannot write at the end', async () => {
    // Both held positions are written when the document ends: a prolog one when
    // the root finally opens, an epilog one after the footer. So an instruction
    // nobody could have refused on arrival is refused here — and refusing has to
    // reach the stream as an error rather than as a throw out of `_flush`, which
    // no caller is in a position to catch.
    for (const instruction of [
      { target: 'xml', data: 'version="1.0"', position: 'prolog' as const },
      { target: 'ok', data: 'ends here ?>', position: 'epilog' as const },
    ]) {
      const serialize = new XmltvSerializeStream();
      Readable.from([
        { type: 'processing-instruction', value: instruction },
        { type: 'channel', value: channels[0]! },
      ]).pipe(serialize);

      await expect(collect(serialize), instruction.target).rejects.toThrow(
        /Invalid processing instruction/,
      );
    }
  });

  it('errors the stream when nothing but a bad prolog instruction was written', async () => {
    // Nothing opened the root, so `_flush` is where the header is written — and
    // the only place this instruction could be refused.
    const serialize = new XmltvSerializeStream();
    Readable.from([
      { type: 'processing-instruction', value: { target: 'a b', data: '', position: 'prolog' } },
    ]).pipe(serialize);

    await expect(collect(serialize)).rejects.toThrow(/Invalid processing instruction target "a b"/);
  });

  it('round-trips a document through a parse -> serialize Node pipeline', async () => {
    const source = await readFile(join(import.meta.dirname, 'fixtures', 'epg-parser-basic.xml'));

    let xml = '';
    await pipeline(
      Readable.from([source]),
      new XmltvParseStream(),
      new XmltvSerializeStream(),
      async (chunks: AsyncIterable<string>) => {
        for await (const chunk of chunks) {
          xml += chunk;
        }
      },
    );

    // Re-serialized output parses back to the same channels and programmes —
    // but for the one date the source gave without an offset, which the writer
    // says, so it comes back as +0000: the same instant, now with its offset.
    const original = parseXmltvString(source.toString('utf8'));
    const roundTripped = parseXmltvString(xml);
    const [first, ...rest] = original.programmes;
    const shown = first!.previouslyShown!;
    expect(shown.start!.offset).toBeNull();
    expect(roundTripped.channels).toEqual(original.channels);
    expect(roundTripped.programmes).toEqual([
      {
        ...first,
        previouslyShown: { ...shown, start: XmltvDate.from(shown.start!, { offset: 0 }) },
      },
      ...rest,
    ]);
  });
});

describe('named time zones', () => {
  const bratislava = 'Europe/Bratislava';

  describe('XmltvDate.zoned', () => {
    it("reads a wall clock in the zone it was written in, not the machine's", () => {
      const summer = XmltvDate.zoned('2026-07-17 20:00', bratislava);
      const winter = XmltvDate.zoned('2026-12-25 18:30', bratislava);

      // The instant is what the guide is merged by; the offset is what it is
      // written with. Both come from the zone rather than from `TZ`.
      expect(summer.toISOString()).toBe('2026-07-17T18:00:00.000Z');
      expect(summer.offset ?? 0).toBe(120);
      expect(XmltvDate.format(summer)).toBe('202607172000 +0200');

      expect(winter.toISOString()).toBe('2026-12-25T17:30:00.000Z');
      expect(winter.offset ?? 0).toBe(60);
      expect(XmltvDate.format(winter)).toBe('202612251830 +0100');
    });

    it.each([
      ['20260717200000', 14, '20260717200000 +0200'],
      ['2026-07-17T20:00:00', 14, '20260717200000 +0200'],
      ['2026-07-17 20:00', 12, '202607172000 +0200'],
      ['202607172000', 12, '202607172000 +0200'],
      ['2026-07-17', 8, '20260717 +0200'],
      ['20260717', 8, '20260717 +0200'],
      ['2026-07', 6, '202607 +0200'],
      ['2026', 4, '2026 +0100'],
    ])('takes %j and keeps how much of it was said', (local, precision, formatted) => {
      const date = XmltvDate.zoned(local, bratislava);

      expect(date.precision).toBe(precision);
      expect(XmltvDate.format(date)).toBe(formatted);
    });

    it('takes the first of an hour the clocks repeated', () => {
      // 03:00 becomes 02:00 that night, so 02:30 happens twice. A guide is read
      // forwards, so it means the first — and the two differ by an hour.
      const repeated = XmltvDate.zoned('2026-10-25 02:30', bratislava);

      expect(repeated.toISOString()).toBe('2026-10-25T00:30:00.000Z');
      expect(repeated.offset ?? 0).toBe(120);

      // Either side of the change is unambiguous and comes out as written.
      expect(XmltvDate.zoned('2026-10-25 01:30', bratislava).toISOString()).toBe(
        '2026-10-24T23:30:00.000Z',
      );
      expect(XmltvDate.zoned('2026-10-25 03:30', bratislava).toISOString()).toBe(
        '2026-10-25T02:30:00.000Z',
      );
    });

    it('moves an hour the clocks skipped forward by the gap', () => {
      // 02:00 becomes 03:00, so 02:30 never happened. It reads as 03:30, which
      // keeps the night in order and the gaps the length the source gave them.
      const skipped = XmltvDate.zoned('2026-03-29 02:30', bratislava);

      expect(skipped.toISOString()).toBe('2026-03-29T01:30:00.000Z');
      expect(skipped.offset ?? 0).toBe(120);
      expect(XmltvDate.format(skipped)).toBe('202603290330 +0200');

      expect(XmltvDate.zoned('2026-03-29 01:30', bratislava).toISOString()).toBe(
        '2026-03-29T00:30:00.000Z',
      );
    });

    it('begins a day whose midnight the clocks skipped at the hour it does begin', () => {
      // Cairo's clocks go forward at midnight. Eight digits would say midnight
      // at the new offset: an hour before the day began, and another instant.
      const day = XmltvDate.zoned('2026-04-24', 'Africa/Cairo');

      expect(day.toISOString()).toBe('2026-04-23T22:00:00.000Z');
      expect(day.text).toBe('20260424010000 +0300');
      expect(XmltvDate.zoned('2026-04-25', 'Africa/Cairo').text).toBe('20260425 +0300');
      // An hour skipped by an hour is a whole hour still, and by half of one is not.
      expect(XmltvDate.zoned('2026-03-29 02', bratislava).text).toBe('2026032903 +0200');
      expect(XmltvDate.zoned('2026-10-04 02', 'Australia/Lord_Howe').text).toBe(
        '20261004023000 +1100',
      );
    });

    it('is written as the date it is, whatever the day, the zone and the digits', () => {
      const wrong: string[] = [];

      for (const zone of [bratislava, 'Africa/Cairo', 'America/Havana', 'Australia/Lord_Howe']) {
        for (let day = Date.UTC(2026, 0, 1); day < Date.UTC(2027, 0, 1); day += 86_400_000) {
          const local = new Date(day).toISOString().slice(0, 10);

          for (const given of [local.slice(0, 7), local, `${local} 02`, `${local} 02:30`]) {
            const date = XmltvDate.zoned(given, zone);

            if (XmltvDate.parse(date.toJSON()).getTime() !== date.getTime()) {
              wrong.push(`${given} ${zone}: ${date.toJSON()} is not ${date.toISOString()}`);
            }
          }
        }
      }

      expect(wrong).toEqual([]);
    });

    // The hour after each change, on the hour, is the change's own instant — and
    // a change found even a second late reads it on the wrong side, an hour out.
    it.each([
      [bratislava, '2026-10-25 03:00', '2026-10-25T02:00:00.000Z', '202610250300 +0100'],
      [bratislava, '2026-10-25 02:59', '2026-10-25T00:59:00.000Z', '202610250259 +0200'],
      [bratislava, '2026-03-29 03:00', '2026-03-29T01:00:00.000Z', '202603290300 +0200'],
      // The first minute the clocks skipped, moved past the gap like the rest.
      [bratislava, '2026-03-29 02:00', '2026-03-29T01:00:00.000Z', '202603290300 +0200'],
      ['America/New_York', '2026-03-08 03:00', '2026-03-08T07:00:00.000Z', '202603080300 -0400'],
    ])('reads %s %s on the right side of the change', (zone, local, instant, formatted) => {
      const date = XmltvDate.zoned(local, zone);

      expect(date.toISOString()).toBe(instant);
      expect(XmltvDate.format(date)).toBe(formatted);
    });

    it('changes offset at the very instant the clocks do', () => {
      const at = (instant: string) => xmltvZoneOffset(bratislava, new Date(instant));

      expect(at('2026-10-25T00:59:59.999Z')).toBe(120);
      expect(at('2026-10-25T01:00:00.000Z')).toBe(60);
      expect(at('2026-03-29T00:59:59.999Z')).toBe(60);
      expect(at('2026-03-29T01:00:00.000Z')).toBe(120);
    });

    it.each([
      ['America/New_York', '2026-11-01 01:30', '2026-11-01T05:30:00.000Z', -240],
      ['America/New_York', '2026-03-08 02:30', '2026-03-08T07:30:00.000Z', -240],
      ['Asia/Kathmandu', '2026-07-17 17:45', '2026-07-17T12:00:00.000Z', 345],
      ['Australia/Sydney', '2026-01-17 23:00', '2026-01-17T12:00:00.000Z', 660],
      ['Australia/Sydney', '2026-07-17 22:00', '2026-07-17T12:00:00.000Z', 600],
      ['UTC', '2026-07-17 20:00', '2026-07-17T20:00:00.000Z', 0],
    ])('handles %s at %s', (zone, local, instant, offset) => {
      const date = XmltvDate.zoned(local, zone);

      expect(date.toISOString()).toBe(instant);
      expect(date.offset ?? 0).toBe(offset);
    });

    it.each([
      '2026-07-17 20:00 +0200',
      '20260717200000 +0200',
      '2026-07-17T20:00:00Z',
      '2026-13-01',
      '2026-04-31',
      '0099-01-01',
      'yesterday',
      '',
      // What JSON has for a time a source did not give, or gave as a number.
      null,
      20_260_717,
    ])('refuses %j', (local) => {
      expect(() => XmltvDate.zoned(local as string, bratislava)).toThrow(XmltvDateError);
    });

    it('says a number is one, where its digits as text would be a time', () => {
      expect(XmltvDate.zoned('20260717', bratislava).text).toBe('20260717 +0200');
      expect(() => XmltvDate.zoned(20_260_717 as never, bratislava)).toThrow(
        'Invalid XMLTV date "20260717": expected a local datetime with no offset, ' +
          'such as "2026-07-17 20:00", as text and not as a number (at index 0)',
      );
    });

    it('names the zone it cannot find', () => {
      expect(() => XmltvDate.zoned('2026-07-17 20:00', 'Europe/Nowhere')).toThrow(
        /Unknown time zone "Europe\/Nowhere"/,
      );
      // One left out is not this machine's.
      expect(() => XmltvDate.zoned('2026-07-17 20:00', undefined as never)).toThrow(RangeError);
      expect(() => XmltvDate.parse('20260717').inZone(undefined as never)).toThrow(RangeError);
    });
  });

  describe('xmltvZone', () => {
    it('resolves a named zone in a parsed datetime, per datetime', () => {
      const timezones = { CET: xmltvZone(bratislava) };

      // The same abbreviation, worth an hour more in July than in January —
      // which is what a source stamping every datetime `CET` actually means.
      expect(XmltvDate.parse('20260717200000 CET', timezones).toISOString()).toBe(
        '2026-07-17T18:00:00.000Z',
      );
      expect(XmltvDate.parse('20261225183000 CET', timezones).toISOString()).toBe(
        '2026-12-25T17:30:00.000Z',
      );
      expect(XmltvDate.parse('20260717200000 CET', timezones).offset ?? 0).toBe(120);
    });

    it('agrees with XmltvDate.zoned about the awkward hours', () => {
      const timezones = { CET: xmltvZone(bratislava) };

      for (const local of ['20261025023000', '20260329023000', '20260717200000']) {
        expect(XmltvDate.parse(`${local} CET`, timezones).getTime(), local).toBe(
          XmltvDate.zoned(local, bratislava).getTime(),
        );
      }
    });

    it('keeps the digits it was given for an hour that never happened', () => {
      const skipped = XmltvDate.parse('20260329023000 CET', { CET: xmltvZone(bratislava) });

      // The same moment `XmltvDate.zoned` reads it as, written the only way a
      // parsed datetime can be: the digits as they came, and the offset from
      // before the change — a parser cannot move the clock it was handed.
      expect(skipped.toISOString()).toBe('2026-03-29T01:30:00.000Z');
      expect(XmltvDate.format(skipped)).toBe('20260329023000 +0100');
      expect(XmltvDate.format(XmltvDate.zoned('20260329023000', bratislava))).toBe(
        '20260329033000 +0200',
      );
    });

    it('still takes a fixed offset, and refuses one that is not an offset', () => {
      expect(XmltvDate.parse('20260717200000 CEST', { CEST: 120 }).toISOString()).toBe(
        '2026-07-17T18:00:00.000Z',
      );
      // One worth nothing is an offset given, not none.
      expect(XmltvDate.parse('20260117180000 WET', { WET: 0 }).offset).toBe(0);
      expect(() => XmltvDate.parse('20260717200000 NUTS', { NUTS: () => Number.NaN })).toThrow(
        /not an offset in minutes/,
      );
    });
  });

  describe('inZone', () => {
    it('leaves the instant alone and says where to read it', () => {
      const instant = XmltvDate.from(new Date('2026-07-17T18:00:00.000Z'));
      const local = instant.inZone(bratislava);

      expect(local.getTime()).toBe(instant.getTime());
      expect(local.offset).toBe(120);
      expect(XmltvDate.format(local)).toBe('20260717200000 +0200');
      expect(instant.offset).toBeNull(); // a new date; the one asked is as it was
      expect(local.inZone(bratislava)).toBe(local); // already read there
    });

    it('gives the same zone a different offset in winter', () => {
      expect(
        XmltvDate.format(XmltvDate.from(new Date('2026-12-25T17:30:00.000Z')).inZone(bratislava)),
      ).toBe('20261225183000 +0100');
    });
  });

  describe('xmltvZoneOffset', () => {
    it('answers in minutes east of Greenwich, at the instant asked about', () => {
      expect(xmltvZoneOffset(bratislava, new Date('2026-07-17T12:00:00Z'))).toBe(120);
      expect(xmltvZoneOffset(bratislava, new Date('2026-12-25T12:00:00Z'))).toBe(60);
      expect(xmltvZoneOffset('America/New_York', new Date('2026-07-17T12:00:00Z'))).toBe(-240);
      expect(xmltvZoneOffset('Asia/Kolkata', new Date('2026-07-17T12:00:00Z'))).toBe(330);
      expect(xmltvZoneOffset('UTC', new Date('2026-07-17T12:00:00Z'))).toBe(0);
    });

    it('defaults to now, and refuses a zone it does not know', () => {
      expect(typeof xmltvZoneOffset('UTC')).toBe('number');
      expect(() => xmltvZoneOffset('Mars/Olympus')).toThrow(RangeError);
    });
  });
});
