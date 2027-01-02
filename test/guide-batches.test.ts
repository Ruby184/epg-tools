/**
 * A guide's batches — what the merge has finished of a channel, a channel-day
 * at a time — and the writer that takes them. The guide's bytes are pinned by
 * the merge suite; this pins the batches themselves and that writing them is
 * writing the same document.
 */

import { compose, Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { XmltvDate } from '../src/xmltv/date.js';
import { CacheManager, MemoryCacheDriver } from '../src/cache/main.js';
import type { CacheStore } from '../src/cache/types.js';
import { addDays } from '../src/core/days.js';
import type { SiteConfig } from '../src/grabber/types.js';
import { prepareGuide, type GuideBatch } from '../src/merge/guide.js';
import { byChannel, channelsIn, shaped, through, within } from '../src/merge/stages.js';
import type { BuildGuideOptions } from '../src/merge/types.js';
import { serializeProgramme, writeXmltvBatches, writeXmltvStream } from '../src/xmltv/serialize.js';
import type { XmltvProgramme } from '../src/xmltv/types.js';

const NOW = new Date('2026-09-06T05:00:00.000Z');
const DAYS = ['2026-09-06', '2026-09-07', '2026-09-08'];

function site(name: string, channels: string[]): SiteConfig<unknown> {
  return {
    site: name,
    channels: channels.map((id) => ({ xmltvId: id, siteId: id, name: `${id} on ${name}` })),
    request: async () => ({}),
    parseDay: () => [],
  };
}

function show(channel: string, day: string, hour: number, title: string): XmltvProgramme {
  const two = String(hour).padStart(2, '0');

  return {
    channel,
    start: XmltvDate.from(new Date(`${day}T${two}:00:00.000Z`)),
    stop: XmltvDate.from(new Date(`${day}T${two}:30:00.000Z`)),
    title: [{ value: title }],
  };
}

async function cacheWith(
  entries: [string, string, string, XmltvProgramme[]][],
): Promise<CacheStore> {
  const cache = new CacheManager({ driver: new MemoryCacheDriver() });

  for (const [siteName, channelId, day, programmes] of entries) {
    await cache.write({ site: siteName, channelId, day }, programmes, {
      grabbedAt: '2026-09-06T04:00:00.000Z',
    });
  }

  return cache;
}

async function batchesOf(
  sites: SiteConfig<unknown>[],
  cache: CacheStore,
  merge?: Parameters<typeof prepareGuide>[0]['merge'],
): Promise<GuideBatch[]> {
  const guide = await prepareGuide({
    sites,
    cache,
    now: NOW,
    startDay: DAYS[0]!,
    days: DAYS.length,
    timeZone: 'UTC',
    ...(merge ? { merge } : {}),
  });
  const batches: GuideBatch[] = [];

  for await (const batch of guide.batches()) {
    batches.push(batch);
  }

  return batches;
}

describe('a guide’s batches', () => {
  it('hands each channel over a channel-day at a time, its last one saying so', async () => {
    const cache = await cacheWith([
      ['a.tv', 'one', DAYS[0]!, [show('one', DAYS[0]!, 6, 'One, Sunday')]],
      ['a.tv', 'one', DAYS[2]!, [show('one', DAYS[2]!, 6, 'One, Tuesday')]],
      ['a.tv', 'two', DAYS[1]!, [show('two', DAYS[1]!, 6, 'Two, Monday')]],
    ]);
    const batches = await batchesOf([site('a.tv', ['one', 'two'])], cache);

    // One a step: three days of each, and every channel's last says so.
    expect(batches.map((batch) => [batch.channel.id, batch.last])).toEqual([
      ['one', false],
      ['one', false],
      ['one', true],
      ['two', false],
      ['two', false],
      ['two', true],
    ]);
    // All of a channel's programmes, once each and in order, across its batches.
    expect(
      batches
        .filter((batch) => batch.channel.id === 'one')
        .flatMap((batch) => batch.programmes.map((p) => p.title[0]!.value)),
    ).toEqual(['One, Sunday', 'One, Tuesday']);
  });

  it('holds back no more than a day: a step hands over what the next cannot change', async () => {
    const cache = await cacheWith(
      DAYS.map(
        (day) =>
          ['a.tv', 'one', day, [show('one', day, 6, day)]] as [
            string,
            string,
            string,
            XmltvProgramme[],
          ],
      ),
    );
    const batches = await batchesOf([site('a.tv', ['one'])], cache);

    // Sunday is out once Monday has been folded in, Monday once Tuesday has —
    // not the whole week at the end.
    expect(batches.map((batch) => batch.programmes.map((p) => p.title[0]!.value))).toEqual([
      [],
      [DAYS[0]],
      [DAYS[1], DAYS[2]],
    ]);
  });

  it('gives each site’s channel its own batches and element under keep-all', async () => {
    const cache = await cacheWith([
      ['a.tv', 'one', DAYS[0]!, [show('one', DAYS[0]!, 6, 'From a')]],
      ['b.tv', 'one', DAYS[0]!, [show('one', DAYS[0]!, 7, 'From b')]],
    ]);
    const batches = await batchesOf([site('a.tv', ['one']), site('b.tv', ['one'])], cache, {
      channelStrategy: 'keep-all',
    });
    const ends = batches.filter((batch) => batch.last);

    expect(ends.map((batch) => batch.channel.displayName[0]!.value)).toEqual([
      'one on a.tv',
      'one on b.tv',
    ]);
  });
});

// More than a hundred guides in some of these, which a busy machine takes its
// time over.
describe('a stretch of the guide', { timeout: 30_000 }, () => {
  const ZONE = 'Europe/Bratislava';
  const WEEK = Array.from(
    { length: 7 },
    (_, index) => `2026-09-${String(6 + index).padStart(2, '0')}`,
  );
  const HOUR = 3_600_000;

  /**
   * One site's entry for one channel-day, `from` to `until` hours after its
   * midnight: an uneven grid, some with no stop, some overrunning the next,
   * and now and then a block published beside the two programmes inside it.
   * By default four in the morning on through the next one — an entry running
   * into the day after, as many sites' do.
   */
  function entry(
    channel: string,
    day: string,
    seed: number,
    zone: string,
    [from, until] = [4, 30],
  ): XmltvProgramme[] {
    const midnight =
      zone === 'UTC' ? Date.parse(`${day}T00:00:00Z`) : Date.parse(`${day}T00:00:00+02:00`);
    const programmes: XmltvProgramme[] = [];
    let at = midnight + from * HOUR + (seed % 3) * 600_000;
    let index = 0;

    while (at < midnight + until * HOUR) {
      const length = (50 + ((seed * 7 + index * 13) % 80)) * 60_000;
      const programme: XmltvProgramme = {
        channel,
        start: XmltvDate.from(new Date(at)),
        title: [{ value: `${channel} ${day} #${index} (${seed})` }],
      };

      if (index % 5 !== 3) {
        // Every few an overrun of the next one, which clipOverlaps cuts.
        programme.stop = XmltvDate.from(
          new Date(at + length + (index % 7 === 1 ? 20 * 60_000 : 0)),
        );
      }

      programmes.push(programme);

      if (index % 11 === 4) {
        programmes.push({
          channel,
          start: XmltvDate.from(new Date(at)),
          stop: XmltvDate.from(new Date(at + 3 * length)),
          title: [{ value: `${channel} ${day} block ${index}` }],
        });
      }

      at += length;
      index++;
    }

    return programmes;
  }

  /** An entry ending at its own midnight, its last programme with no stop: the next day says when it ended. */
  function closing(channel: string, day: string, seed: number): XmltvProgramme[] {
    const programmes = entry(channel, day, seed, ZONE, [0, 24]).filter(
      (programme) => programme.start.getTime() < Date.parse(`${day}T22:00:00+02:00`),
    );

    delete programmes.at(-1)!.stop;

    return programmes;
  }

  async function weekOf(week: readonly string[] = WEEK): Promise<CacheStore> {
    const entries: [string, string, string, XmltvProgramme[]][] = [];
    // And the day before it, for what is on as the week begins.
    const days = [addDays(week[0]!, -1), ...week];

    for (const [place, day] of days.entries()) {
      const index = place - 1;

      entries.push(
        ['a.tv', 'one', day, entry('one', day, index + 1, ZONE)],
        ['a.tv', 'two', day, entry('two', day, index + 5, ZONE)],
        // The same channel from another site, a few minutes off its grid.
        ['b.tv', 'one', day, entry('one', day, index + 2, ZONE)],
        ['c.tv', 'three', day, entry('three', day, index + 9, 'UTC')],
        // A day that opens the evening before: its own evening is in the next
        // day's entry, and nowhere else.
        ['d.tv', 'four', day, entry('four', day, index + 3, ZONE, [-4, 20])],
        ['e.tv', 'five', day, closing('five', day, index + 4)],
      );

      // A channel with days of nothing in the middle of the week.
      if (index < 2 || index > 4) {
        entries.push(['f.tv', 'six', day, entry('six', day, index + 6, ZONE)]);
      }
    }

    return cacheWith(entries);
  }

  /** Timeshifts of an hour or two, as a guide has them. */
  const TIMESHIFTS = [
    { xmltvId: 'one.plus1', from: 'one', offset: 60 },
    { xmltvId: 'two.minus2', from: 'two', offset: -120 },
  ];

  /**
   * As far as a shift goes, nearly a day either way: what such a channel shows
   * in a stretch is its source's from almost a day before or after — an entry
   * running on into the next morning, two days back, still on as it opens.
   * Kept apart from {@link TIMESHIFTS}, the read they widen covering the day
   * either side for everything else.
   */
  const NEARLY_A_DAY = [
    { xmltvId: 'one.plus23', from: 'one', offset: 23 * 60 },
    { xmltvId: 'five.minus23', from: 'five', offset: -23 * 60 },
  ];

  const options = (
    cache: CacheStore,
    extra: Partial<BuildGuideOptions> = {},
  ): BuildGuideOptions => ({
    sites: [
      site('a.tv', ['one', 'two']),
      site('b.tv', ['one']),
      { ...site('c.tv', ['three']), dayZone: 'UTC' },
      site('d.tv', ['four']),
      site('e.tv', ['five']),
      site('f.tv', ['six']),
    ],
    cache,
    now: new Date(`${WEEK[0]}T05:00:00Z`),
    startDay: WEEK[0]!,
    days: WEEK.length,
    timeZone: ZONE,
    derived: TIMESHIFTS,
    ...extra,
  });

  /** What is on in a stretch, channel by channel, each programme as the guide writes it. */
  async function onIn(
    guideOptions: BuildGuideOptions,
    from: Date | undefined,
    to: Date | undefined,
    narrowed: boolean,
  ): Promise<string[][]> {
    const guide = await prepareGuide(guideOptions, narrowed ? to : undefined);
    const found: string[][] = [];

    for await (const { channel, programmes } of through(
      guide.batches(),
      within(from, to),
      byChannel(),
    )) {
      found.push([channel.id, ...programmes.map((programme) => serializeProgramme(programme))]);
    }

    return found;
  }

  /** The stretches asked of a week whose first midnight is `start`. */
  const stretchesFrom = (start: number): [Date | undefined, Date | undefined][] => [
    // Across every midnight and noon, an evening's now-and-next at a time.
    ...Array.from({ length: 16 }, (_, index): [Date, Date] => [
      new Date(start + (index * 12 - 2) * HOUR),
      new Date(start + (index * 12 + 1) * HOUR),
    ]),
    // Evenings ending well before midnight, a timeshift's hours short of it:
    // what is on in them is still the next day's to say.
    ...Array.from({ length: 6 }, (_, index): [Date, Date] => [
      new Date(start + (index * 24 + 19) * HOUR),
      new Date(start + (index * 24 + 21.5) * HOUR),
    ]),
    // A day and more, and both edges of the window and past them.
    [new Date(start + 50 * HOUR), new Date(start + 80 * HOUR)],
    [new Date(start - 30 * HOUR), new Date(start + 2 * HOUR)],
    [new Date(start + 160 * HOUR), new Date(start + 200 * HOUR)],
    [new Date(start + 400 * HOUR), new Date(start + 403 * HOUR)],
    [new Date(start + 5 * HOUR), new Date(start + 3 * HOUR)],
    // Open at one end or the other.
    [undefined, new Date(start + 30 * HOUR)],
    [new Date(start + 130 * HOUR), undefined],
    // To what a source writes for no end, already the year 10000 in Bratislava.
    [new Date(start + 130 * HOUR), new Date('9999-12-31T23:59:59Z')],
  ];
  const start = Date.parse(`${WEEK[0]}T00:00:00+02:00`);
  const stretches = stretchesFrom(start);

  it('hands over what the whole guide has on in it, however it falls', async () => {
    const cache = await weekOf();

    // On its own, as a channel moved as far the other way reads the days it needs.
    const ahead = [{ xmltvId: 'four.minus23', from: 'four', offset: -23 * 60 }];

    for (const derived of [TIMESHIFTS, NEARLY_A_DAY, ahead]) {
      const guideOptions = options(cache, { derived });

      for (const [from, to] of stretches) {
        expect(
          await onIn(guideOptions, from, to, true),
          `${derived.at(-1)!.xmltvId}: ${from?.toISOString()} – ${to?.toISOString()}`,
        ).toEqual(await onIn(guideOptions, from, to, false));
      }
    }
  });

  it('does so under every way of merging', async () => {
    const cache = await weekOf();
    const ways: NonNullable<BuildGuideOptions['merge']>[] = [
      { programmeStrategy: 'backfill' },
      { programmeStrategy: 'concat' },
      { channelStrategy: 'first-wins' },
      { channelStrategy: 'keep-all' },
      { clampToWindow: true },
      { dropContainers: false, clipOverlaps: false, fillStop: { maxMs: 30 * 60_000 } },
      // One that reads what follows each programme, and drops one now and then.
      {
        transform: (programme, { next }) =>
          programme.title[0]!.value.includes('#7 (')
            ? undefined
            : { ...programme, desc: [{ value: `then ${next?.title[0]?.value ?? 'nothing yet'}` }] },
      },
    ];

    for (const merge of ways) {
      // Under keep-all a channel two sites carry is two, so nothing can be
      // derived from it.
      const guideOptions = options(cache, {
        merge,
        ...(merge.channelStrategy === 'keep-all' ? { derived: [] } : {}),
      });

      for (const [from, to] of stretches.filter((_, index) => index % 2 === 0)) {
        expect(
          await onIn(guideOptions, from, to, true),
          `${JSON.stringify(merge)}: ${from?.toISOString()} – ${to?.toISOString()}`,
        ).toEqual(await onIn(guideOptions, from, to, false));
      }
    }
  });

  it('does so across the nights the clocks change', async () => {
    // 29 March and 25 October 2026: a day of 23 hours and one of 25 in Bratislava.
    for (const first of [Date.UTC(2026, 2, 26), Date.UTC(2026, 9, 22)]) {
      const week = Array.from({ length: 7 }, (_, index) =>
        new Date(first + index * 86_400_000).toISOString().slice(0, 10),
      );
      const guideOptions = options(await weekOf(week), {
        now: new Date(`${week[0]}T05:00:00Z`),
        startDay: week[0]!,
        days: week.length,
      });

      for (const [from, to] of stretchesFrom(Date.parse(`${week[0]}T00:00:00+02:00`))) {
        expect(
          await onIn(guideOptions, from, to, true),
          `${from?.toISOString()} – ${to?.toISOString()}`,
        ).toEqual(await onIn(guideOptions, from, to, false));
      }
    }
  });

  it('does so with gaps filled, by reading the whole window', async () => {
    const cache = await weekOf();

    // Days into the hole in the middle of the week, where a block on in the
    // stretch is laid from a programme days before it.
    for (const edges of [true, false]) {
      const guideOptions = options(cache, { merge: { fillGaps: { blockMs: HOUR, edges } } });

      for (const [from, to] of [...stretches.slice(0, 4), ...stretches.slice(6, 10)]) {
        expect(await onIn(guideOptions, from, to, true)).toEqual(
          await onIn(guideOptions, from, to, false),
        );
      }
    }
  });

  it('has what began days before it and is still on', async () => {
    const long: XmltvProgramme = {
      channel: 'one',
      start: XmltvDate.from(new Date(start + 10 * HOUR)),
      stop: XmltvDate.from(new Date(start + 84 * HOUR)),
      title: [{ value: 'Off air' }],
    };
    const cache = await cacheWith([['a.tv', 'one', WEEK[0]!, [long]]]);
    const guideOptions = options(cache, { sites: [site('a.tv', ['one'])], derived: [] });
    const [from, to] = [new Date(start + 81 * HOUR), new Date(start + 83 * HOUR)];
    const found = await onIn(guideOptions, from, to, true);

    expect(found).toEqual(await onIn(guideOptions, from, to, false));
    expect(found[0]![1]).toContain('Off air');
  });

  it('reads no more days than what is on in it can come from', async () => {
    const cache = await weekOf();
    let reads = 0;
    const counted: CacheStore = Object.assign(Object.create(cache) as CacheStore, {
      read: (...args: Parameters<CacheStore['read']>) => {
        reads++;

        return cache.read(...args);
      },
    });
    const from = new Date(start + 2 * HOUR);
    const to = new Date(start + 5 * HOUR);
    const guideOptions = options(counted);

    await onIn(guideOptions, from, to, false);
    const whole = reads;

    reads = 0;
    await onIn(guideOptions, from, to, true);

    // Two days of seven for a stretch on the first — and one more on either side
    // for the site keeping UTC days, whose own days the guide's straddle.
    expect(reads).toBeLessThan(whole / 2);
    expect(reads).toBeGreaterThan(0);
  });
});

describe('writeXmltvBatches', () => {
  it('writes what writeXmltvStream writes of the same programmes', async () => {
    const programmes = DAYS.flatMap((day) => [
      show('one', day, 6, day),
      show('one', day, 8, `${day} late`),
    ]);
    const input = {
      meta: { generatorInfoName: 'test' },
      channels: [{ id: 'one', displayName: [{ value: 'One' }] }],
    };
    let streamed = '';
    let batched = '';

    for await (const chunk of writeXmltvStream({ ...input, programmes }, { indent: 2 })) {
      streamed += chunk;
    }

    for await (const chunk of writeXmltvBatches(
      { ...input, programmes: [programmes.slice(0, 2), [], programmes.slice(2)] },
      { indent: 2 },
    )) {
      batched += chunk;
    }

    expect(batched).toBe(streamed);
  });
});

describe('the stages', () => {
  const one = { id: 'one', displayName: [{ value: 'One' }] };
  const two = { id: 'two', displayName: [{ value: 'Two' }] };
  const batches: GuideBatch[] = [
    { channel: one, programmes: [show('one', DAYS[0]!, 6, 'early')], last: false },
    { channel: one, programmes: [show('one', DAYS[0]!, 20, 'late')], last: true },
    { channel: two, programmes: [show('two', DAYS[0]!, 6, 'other')], last: true },
  ];

  async function* source(): AsyncGenerator<GuideBatch> {
    yield* batches;
  }

  it('go one after another, in the order given', async () => {
    const found: { channel: string; titles: string[] }[] = [];

    for await (const { channel, programmes } of through(
      source(),
      channelsIn(new Set(['one'])),
      within(new Date(`${DAYS[0]}T12:00:00.000Z`), undefined),
      byChannel(),
    )) {
      found.push({ channel: channel.id, titles: programmes.map((p) => p.title[0]!.value) });
    }

    expect(found).toEqual([{ channel: 'one', titles: ['late'] }]);
  });

  it('gather a channel of more programmes than a call takes arguments', async () => {
    const many = Array.from({ length: 200_000 }, () => batches[0]!.programmes[0]!);
    const found: number[] = [];

    async function* large(): AsyncGenerator<GuideBatch> {
      yield { channel: one, programmes: many, last: true };
    }

    for await (const { programmes } of byChannel()(large())) {
      found.push(programmes.length);
    }

    expect(found).toEqual([200_000]);
  });

  it('hand a source back untouched when there is nothing to do', () => {
    const given = source();

    expect(within(undefined, undefined)(given)).toBe(given);
    expect(shaped(undefined)(given)).toBe(given);
  });

  it('go into stream.compose as they are', async () => {
    const found: string[] = [];

    for await (const group of compose(
      Readable.from(source()),
      channelsIn(new Set(['two'])),
      byChannel(),
    )) {
      found.push((group as { channel: { id: string } }).channel.id);
    }

    expect(found).toEqual(['two']);
  });
});
