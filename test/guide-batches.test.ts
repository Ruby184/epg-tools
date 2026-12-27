/**
 * A guide's batches — what the merge has finished of a channel, a channel-day
 * at a time — and the writer that takes them. The guide's bytes are pinned by
 * the merge suite; this pins the batches themselves and that writing them is
 * writing the same document.
 */

import { compose, Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { CacheManager, MemoryCacheDriver } from '../src/cache/main.js';
import type { CacheStore } from '../src/cache/types.js';
import type { SiteConfig } from '../src/grabber/types.js';
import { prepareGuide, type GuideBatch } from '../src/merge/guide.js';
import { byChannel, channelsIn, shaped, through, within } from '../src/merge/stages.js';
import { writeXmltvBatches, writeXmltvStream } from '../src/xmltv/serialize.js';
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
    start: new Date(`${day}T${two}:00:00.000Z`),
    stop: new Date(`${day}T${two}:30:00.000Z`),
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
