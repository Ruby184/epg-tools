import { getEventListeners } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, expectTypeOf, it } from 'vitest';
import { CacheManager, MemoryCacheDriver } from '../src/cache/main.js';
import type { CacheStore } from '../src/cache/main.js';
import { errorMessage } from '../src/core/error.js';
import { defineGridSite, grab } from '../src/grabber/main.js';
import type { GridSiteOptions, GridSlot } from '../src/grabber/main.js';
import { generateGuide } from '../src/merge/main.js';
import type { Reporter } from '../src/core/events.js';
import { collect } from './reporting.js';

// A Sunday, and the Monday after it — summer time in Bratislava.
const NOW = new Date('2026-09-06T05:00:00.000Z');
const SATURDAY = '2026-09-05';
const DAY = '2026-09-06';
const NEXT = '2026-09-07';
const ZONE = 'Europe/Bratislava';

const store = (): CacheStore => new CacheManager({ driver: new MemoryCacheDriver() });

const site = (
  grid: GridSiteOptions['grid'],
  options: Partial<Omit<GridSiteOptions, 'request'>> = {},
) =>
  defineGridSite({
    site: 'loop',
    channels: [{ siteId: 'promo', xmltvId: 'promo.sk', name: 'Promo' }],
    days: 1,
    grid,
    ...options,
  });

/** The same slots every day. */
const every =
  (...slots: GridSlot[]): GridSiteOptions['grid'] =>
  () =>
    slots;

/** The guide a run of these sites produces, over the window the run grabbed. */
async function guide(
  sites: ReturnType<typeof site>[],
  {
    cache = store(),
    days = 1,
    now = NOW,
    startDay = DAY,
    reporter,
  }: { cache?: CacheStore; days?: number; now?: Date; startDay?: string; reporter?: Reporter } = {},
): Promise<string> {
  await grab(sites, {
    cache,
    now,
    timeZone: ZONE,
    days,
    startDay,
    ...(reporter ? { reporter } : {}),
  });

  let xml = '';

  for await (const chunk of generateGuide({ sites, cache, days, startDay, now, timeZone: ZONE })) {
    xml += chunk;
  }

  return xml;
}

const count = (xml: string, text: string): number => xml.split(text).length - 1;

let running: Server | undefined;

afterEach(async () => {
  const server = running;

  running = undefined;

  if (server) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

/** A site publishing its week as JSON, answering `status()` — and how often it was asked. */
async function publishing(
  week: Record<string, GridSlot[]>,
  status: () => number = () => 200,
): Promise<{ url: string; asked: () => number }> {
  let asked = 0;
  const server = createServer((request, response) => {
    asked++;
    response.writeHead(status(), { 'content-type': 'application/json' });
    response.end(JSON.stringify(week));
  });

  running = server;
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

  return {
    url: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/`,
    asked: () => asked,
  };
}

const WEEK: Record<string, GridSlot[]> = {
  '7': [{ at: '08:00', minutes: 30, title: 'Nedeľa' }],
  '1': [{ at: '08:00', minutes: 30, title: 'Pondelok' }],
};

describe('defineGridSite', () => {
  it('asks the grid about each channel-day once, and the day before the first, by ISO weekday', async () => {
    const asked: string[] = [];

    await guide(
      [
        site(
          ({ channel, day, weekday }) => {
            asked.push(`${channel.xmltvId} ${day} ${String(weekday)}`);

            return [];
          },
          {
            channels: [
              { siteId: 'one', xmltvId: 'one.sk' },
              { siteId: 'two', xmltvId: 'two.sk' },
            ],
            days: 2,
          },
        ),
      ],
      { days: 2 },
    );

    // Saturday for what it wrote past its midnight, which is Sunday's.
    expect(asked).toEqual([
      `one.sk ${DAY} 7`,
      `one.sk ${SATURDAY} 6`,
      `one.sk ${NEXT} 1`,
      `two.sk ${DAY} 7`,
      `two.sk ${SATURDAY} 6`,
      `two.sk ${NEXT} 1`,
    ]);
  });

  it('starts a slot on the run`s clock and stops it so many minutes later', async () => {
    const xml = await guide([site(every({ at: '20:00', minutes: 90, title: 'Film' }))]);

    // Both to the minute, as `20:00` gives it.
    expect(xml).toContain('start="202609062000 +0200" stop="202609062130 +0200"');
  });

  it('stops a slot to the second where its start or its length has one', async () => {
    const xml = await guide([
      site(
        every(
          { at: '20:00:30', minutes: 1, title: 'Seconds' },
          { at: '21:00', minutes: 1.5, title: 'Half' },
        ),
      ),
    ]);

    expect(xml).toContain('start="20260906200030 +0200" stop="20260906200130 +0200"');
    expect(xml).toContain('start="202609062100 +0200" stop="20260906210130 +0200"');
  });

  it('files a slot written past midnight under the day it starts', async () => {
    const run = collect();
    const xml = await guide(
      [
        site(
          ({ weekday }) => (weekday === 7 ? [{ at: '25:30', minutes: 60, title: 'Night' }] : []),
          { days: 2 },
        ),
      ],
      { days: 2, reporter: run.reporter },
    );

    // Sunday's `25:30` is Monday's, as an XMLTV source would file it.
    expect(run.of('entry:fetched').map((event) => [event.day, event.programmes])).toEqual([
      [DAY, 0],
      [NEXT, 1],
    ]);
    expect(count(xml, 'start="202609070130 +0200" stop="202609070230 +0200"')).toBe(1);
  });

  it('has what the day before the window wrote past its midnight', async () => {
    const xml = await guide([
      site(({ weekday }) => (weekday === 6 ? [{ at: '25:30', minutes: 60, title: 'Night' }] : [])),
    ]);

    // Saturday's `25:30`, which airs on Sunday, in a guide that begins on Sunday.
    expect(xml).toContain('start="202609060130 +0200" stop="202609060230 +0200"');
  });

  it('leaves out what starts after the window, though its last day wrote it', async () => {
    const run = collect();

    await guide([site(every({ at: '25:30', minutes: 60, title: 'Night' }))], {
      reporter: run.reporter,
    });

    expect(run.of('entry:fetched')).toMatchObject([{ day: DAY, programmes: 1 }]);
  });

  it('has nothing from a day before the window the grid has nothing to say about, and notes it', async () => {
    const run = collect();

    await guide(
      [
        site(({ day }) => {
          if (day !== DAY) throw new Error(`no timetable for ${day}`);

          return [{ at: '08:00', minutes: 30, title: 'Loop' }];
        }),
      ],
      { reporter: run.reporter },
    );

    // A grid kept for the window's own dates: the day before is not one.
    expect(run.failures).toEqual([]);
    expect(run.of('site:warning')).toEqual([]);
    expect(run.of('site:note').map((event) => event.message)).toEqual([
      `promo.sk ${DAY}: nothing of ${SATURDAY}'s past its midnight, as the grid could not say what is on it: no timetable for ${SATURDAY}`,
    ]);
    expect(run.of('entry:fetched')).toMatchObject([{ day: DAY, programmes: 1 }]);
  });

  it('reads its times on the site`s dayZone, and writes them in the guide`s', async () => {
    const xml = await guide([
      site(every({ at: '20:00', minutes: 60, title: 'News' }), { dayZone: 'utc' }),
    ]);

    // 20:00 on a UTC day is 22:00 in Bratislava's summer — its stop too.
    expect(xml).toContain('start="202609062200 +0200" stop="202609062300 +0200"');
    expect(xml).not.toContain('start="202609062000 +0200"');
  });

  it('times a slot across the night the clocks go back by the minute, not the wall', async () => {
    const autumn = new Date('2026-10-25T05:00:00.000Z');
    const xml = await guide([site(every({ at: '01:00', minutes: 180, title: 'Late film' }))], {
      now: autumn,
      startDay: '2026-10-25',
    });

    // Three hours from 01:00 summer time, with an hour given back at 03:00.
    expect(xml).toContain('start="202610250100 +0200" stop="202610250300 +0100"');
  });

  it('writes a description, a premiere and a rerun, in the channel`s language', async () => {
    const xml = await guide([
      site(
        every(
          { at: '18:00', minutes: 30, title: 'Správy', desc: 'Zo dňa.', premiere: true },
          { at: '23:00', minutes: 30, title: 'Správy znova', rerun: true },
        ),
        { channels: [{ siteId: 'promo', xmltvId: 'promo.sk', lang: 'sk' }] },
      ),
    ]);

    expect(xml).toContain('<title lang="sk">Správy</title>');
    expect(xml).toContain('<desc lang="sk">Zo dňa.</desc>');
    // Each on its own programme.
    const programmes = xml.split('<programme ').slice(1);
    const first = programmes.find((element) => element.includes('<title lang="sk">Správy</title>'));
    const again = programmes.find((element) => element.includes('Správy znova'));

    expect(first).toContain('<premiere');
    expect(first).not.toContain('<previously-shown');
    expect(again).toContain('<previously-shown');
    expect(again).not.toContain('<premiere');
  });

  it('waits for a grid that answers later', async () => {
    const xml = await guide([
      site(async () => {
        await Promise.resolve();

        return [{ at: '09:00', minutes: 30, title: 'Ranné správy' }];
      }),
    ]);

    expect(xml).toContain('Ranné správy');
  });

  it('leaves out a slot it cannot place, and says so once a pass', async () => {
    const run = collect();
    const slots = [
      { at: '05:00', minutes: 30 },
      { at: '05:30', minutes: 30, title: '   ' },
      { at: '6', minutes: 30, title: 'No time' },
      { at: '07:00', minutes: 0, title: 'No length' },
      { at: '07:10', minutes: 0.001, title: 'A blink' },
      { at: '07:20', minutes: '90', title: 'Text' },
      { at: '07:30', minutes: Number.NaN, title: 'Not a length' },
      { at: '07:40', minutes: Number.POSITIVE_INFINITY, title: 'Forever' },
      { at: '07:50', minutes: 1441, title: 'Over a day' },
      { at: '48:00', minutes: 30, title: 'Typo' },
      { at: '23:00', minutes: 1440, title: 'A day' },
      { at: '08:00', minutes: 30, title: 'Placed', desc: 42, premiere: 'yes' },
      { at: '09:00', minutes: 30, title: 'No desc', desc: null, rerun: null },
      { at: '10:00', minutes: 30, title: 'Blank desc', desc: '  ' },
    ] as unknown as GridSlot[];
    const xml = await guide(
      [
        site(() => [null, ...slots] as unknown as GridSlot[], {
          channels: [
            { siteId: 'one', xmltvId: 'one.sk' },
            { siteId: 'two', xmltvId: 'two.sk' },
          ],
          days: 2,
        }),
      ],
      { days: 2, reporter: run.reporter },
    );

    // The same slots for both channels on both days, said about once.
    expect(run.of('site:warning').map((event) => event.message)).toEqual([
      `one.sk ${DAY}: left out null, which is no slot`,
      `one.sk ${DAY}: a slot at "05:00" left out: it has no title`,
      `one.sk ${DAY}: a slot at "05:30" left out: it has no title`,
      `one.sk ${DAY}: "No time" left out, at "6": expected a time of day such as "20:00" or "20:00:30"`,
      `one.sk ${DAY}: "No length" left out: it runs 0 minutes, where a slot runs more than none and a day at most`,
      `one.sk ${DAY}: "A blink" left out: it runs 0.001 minutes, where a slot runs more than none and a day at most`,
      `one.sk ${DAY}: "Text" left out: its minutes, "90", are no number`,
      `one.sk ${DAY}: "Not a length" left out: it runs NaN minutes, where a slot runs more than none and a day at most`,
      `one.sk ${DAY}: "Forever" left out: it runs Infinity minutes, where a slot runs more than none and a day at most`,
      `one.sk ${DAY}: "Over a day" left out: it runs 1441 minutes, where a slot runs more than none and a day at most`,
      `one.sk ${DAY}: "Typo" left out: at "48:00", it starts after the next day`,
      `one.sk ${DAY}: "Placed" written without its desc, 42, which is no text; and its premiere, "yes", which is neither true nor false`,
    ]);
    expect(xml).toContain('<title>A day</title>');
    expect(xml).toContain('<title>Placed</title>');
    expect(xml).toContain('<title>No desc</title>');
    expect(xml).toContain('<title>Blank desc</title>');
    expect(xml).not.toContain('<desc');
    expect(xml).not.toContain('<premiere');
  });

  it('says a slot written inside the grid once a pass too, though it is a new one each time', async () => {
    const run = collect();

    await guide(
      [
        site(() => [{ at: '07:00', minutes: 0, title: 'No length' }], {
          channels: [
            { siteId: 'one', xmltvId: 'one.sk' },
            { siteId: 'two', xmltvId: 'two.sk' },
          ],
          days: 2,
        }),
      ],
      { days: 2, reporter: run.reporter },
    );

    expect(run.of('site:warning').map((event) => event.message)).toEqual([
      `one.sk ${DAY}: "No length" left out: it runs 0 minutes, where a slot runs more than none and a day at most`,
    ]);
  });

  it('leaves out a slot the clock skips the night it goes forward, and notes it', async () => {
    const run = collect();
    const spring = new Date('2026-03-29T05:00:00.000Z');
    const xml = await guide(
      [
        site(
          every(
            { at: '01:00', minutes: 60, title: 'Show 1' },
            { at: '02:00', minutes: 60, title: 'Show 2' },
            { at: '03:00', minutes: 60, title: 'Show 3' },
          ),
        ),
      ],
      { now: spring, startDay: '2026-03-29', reporter: run.reporter },
    );

    // 02:00 is read as 03:00, where it would be one programme with Show 3.
    expect(xml).toContain('start="202603290100 +0100" stop="202603290300 +0200"');
    expect(xml).toContain('start="202603290300 +0200" stop="202603290400 +0200"');
    expect(xml).not.toContain('Show 2');
    expect(run.of('site:note').map((event) => event.message)).toContain(
      'promo.sk 2026-03-29: "Show 2" left out: the clock skips "02:00" on 2026-03-29',
    );
    expect(run.of('site:warning')).toEqual([]);
  });

  it('holds no cancelled run up with a grid that does not listen', async () => {
    const stop = new AbortController();
    const began = Date.now();

    await grab(
      [
        site(() => {
          setTimeout(() => stop.abort(), 20);

          // Never settles, and takes no notice of its signal.
          return new Promise<GridSlot[]>(() => undefined);
        }),
      ],
      { cache: store(), now: NOW, timeZone: ZONE, signal: stop.signal },
    ).catch(() => undefined);

    expect(Date.now() - began).toBeLessThan(2_000);
  });

  it('leaves nothing listening to the run`s signal once it is done', async () => {
    const stop = new AbortController();
    let heard: AbortSignal | undefined;

    await grab(
      [
        site(
          ({ signal }) => {
            heard = signal;

            return [{ at: '08:00', minutes: 30, title: 'Loop' }];
          },
          {
            channels: [
              { siteId: 'one', xmltvId: 'one.sk' },
              { siteId: 'two', xmltvId: 'two.sk' },
            ],
            days: 3,
          },
        ),
      ],
      { cache: store(), now: NOW, timeZone: ZONE, signal: stop.signal },
    );

    expect(heard).toBeDefined();
    expect(getEventListeners(heard!, 'abort')).toHaveLength(0);
    expect(getEventListeners(stop.signal, 'abort')).toHaveLength(0);
  });

  it('fails a channel-day the grid throws nothing for with something that says so', async () => {
    const run = collect();
    const nothing: unknown = undefined;

    await guide(
      [
        site(
          ({ weekday }) => {
            if (weekday === 7) throw nothing;

            return [];
          },
          { days: 2 },
        ),
      ],
      { days: 2, reporter: run.reporter },
    );

    expect(run.of('entry:failed').map((event) => errorMessage(event.error))).toEqual([
      'the grid failed, and threw nothing to say why',
    ]);
    expect(run.of('site:note').map((event) => event.message)).toContain(
      `promo.sk ${NEXT}: nothing of ${DAY}'s past its midnight, as the grid could not say what is on it: the grid failed, and threw nothing to say why`,
    );
  });

  it('asks about a day the grid failed for once, not again as the day before the next', async () => {
    const asked: string[] = [];

    await guide(
      [
        site(
          ({ day }) => {
            asked.push(day);

            if (day === DAY) throw new Error('timetable unreadable');

            return [];
          },
          { days: 2 },
        ),
      ],
      { days: 2 },
    );

    expect(asked).toEqual([DAY, NEXT]);
  });

  it('asks about the day before a stale day when the one before it in the pass is not that day', async () => {
    const cache = store();
    let nights = false;
    // Sunday is always fetched, Tuesday is empty until Monday's night slot,
    // and Monday is kept: two stale days with a fresh one between them.
    const sites = [
      site(
        ({ weekday }) =>
          weekday === 1
            ? [
                { at: '08:00', minutes: 30, title: 'Monday' },
                ...(nights ? [{ at: '25:30', minutes: 60, title: 'Monday night' }] : []),
              ]
            : weekday === 7
              ? [{ at: '08:00', minutes: 30, title: 'Sunday' }]
              : [],
        { days: 3, staleness: { alwaysRefetchDays: 1, emptyMaxAgeDays: 0 } },
      ),
    ];

    await guide(sites, { cache, days: 3 });
    nights = true;

    const run = collect();

    await guide(sites, {
      cache,
      days: 3,
      now: new Date(NOW.getTime() + 60_000),
      reporter: run.reporter,
    });

    expect(run.of('entry:fetched').map((event) => [event.day, event.programmes])).toEqual([
      [DAY, 1],
      ['2026-09-08', 1],
    ]);
  });

  it('asks nothing of the network', async () => {
    const run = collect();

    await grab([site(every({ at: '08:00', minutes: 30, title: 'Loop' }))], {
      cache: store(),
      now: NOW,
      timeZone: ZONE,
      reporter: run.reporter,
    });

    expect(run.of('site:done')).toMatchObject([{ requests: 0, fetched: 1, failed: 0 }]);
  });

  it('writes its whole window afresh on every run, so an edited grid shows on the next', async () => {
    const cache = store();
    let title = 'Old';
    const sites = [site(() => [{ at: '08:00', minutes: 30, title }], { days: 2 })];

    await guide(sites, { cache, days: 2 });
    title = 'New';

    // At the same instant, as a run whose clock has stepped back would be.
    const xml = await guide(sites, { cache, days: 2 });

    // Tomorrow too, which a cache's freshness would have kept.
    expect(count(xml, '<title>New</title>')).toBe(2);
    expect(xml).not.toContain('Old');
  });

  it('writes an empty day afresh too, so a slot added to it shows on the next run', async () => {
    const cache = store();
    let monday: GridSlot[] = [];
    const sites = [
      site(
        ({ weekday }) => (weekday === 1 ? monday : [{ at: '08:00', minutes: 30, title: 'Sunday' }]),
        { days: 2 },
      ),
    ];

    await guide(sites, { cache, days: 2 });
    monday = [{ at: '08:00', minutes: 30, title: 'Monday' }];

    // A minute on: an empty entry a day old would otherwise be kept a day.
    const xml = await guide(sites, { cache, days: 2, now: new Date(NOW.getTime() + 60_000) });

    expect(xml).toContain('<title>Monday</title>');
  });

  it('keeps to a staleness of the site`s own, rather than adding to it', async () => {
    const cache = store();
    let title = 'Old';
    const sites = [
      site(() => [{ at: '08:00', minutes: 30, title }], {
        days: 2,
        staleness: { alwaysRefetchDays: 0 },
      }),
    ];

    await guide(sites, { cache, days: 2 });
    title = 'New';

    const xml = await guide(sites, { cache, days: 2, now: new Date(NOW.getTime() + 60_000) });

    expect(count(xml, '<title>Old</title>')).toBe(2);
    expect(xml).not.toContain('New');
  });

  it('gives each site a staleness of its own', () => {
    const one = site(() => []);
    const two = site(() => []);

    expect(one.staleness).toEqual(two.staleness);
    expect(one.staleness).not.toBe(two.staleness);
  });

  it('hands the grid the run`s signal, and stops asking once it is aborted', async () => {
    const stop = new AbortController();
    const signals: (AbortSignal | undefined)[] = [];

    await grab(
      [
        site(
          ({ signal }) => {
            signals.push(signal);
            stop.abort();

            throw new Error('timetable unreadable');
          },
          {
            channels: [
              { siteId: 'one', xmltvId: 'one.sk' },
              { siteId: 'two', xmltvId: 'two.sk' },
            ],
            days: 2,
          },
        ),
      ],
      { cache: store(), now: NOW, timeZone: ZONE, signal: stop.signal },
    ).catch(() => undefined);

    // Asked once: every channel-day after it would have thrown as well.
    expect(signals).toHaveLength(1);
    expect(signals[0]?.aborted).toBe(true);
  });

  it('keeps a channel list it fetched, as the run does not refresh it', async () => {
    const cache = store();
    let fetched = 0;
    const sites = [
      site(every({ at: '08:00', minutes: 30, title: 'Loop' }), {
        cacheChannels: true,
        channels: () => {
          fetched++;

          return [{ siteId: 'promo', xmltvId: 'promo.sk' }];
        },
      }),
    ];

    await grab(sites, { cache, now: NOW, timeZone: ZONE });
    await grab(sites, { cache, now: new Date(NOW.getTime() + 60_000), timeZone: ZONE });

    expect(fetched).toBe(1);
  });

  it('fails only the channel-days the grid could not answer for', async () => {
    const run = collect();

    await grab(
      [
        site(
          ({ channel, weekday }) => {
            if (channel.xmltvId === 'one.sk' && weekday === 1) {
              throw new Error('timetable unreadable');
            }

            return [{ at: '08:00', minutes: 30, title: 'Loop' }];
          },
          {
            channels: [
              { siteId: 'one', xmltvId: 'one.sk' },
              { siteId: 'two', xmltvId: 'two.sk' },
            ],
            days: 2,
          },
        ),
      ],
      { cache: store(), now: NOW, timeZone: ZONE, reporter: run.reporter },
    );

    // Two's days, after one's Monday, are written all the same.
    expect(run.of('entry:fetched').map((event) => `${event.channelId} ${event.day}`)).toEqual([
      `one.sk ${DAY}`,
      `two.sk ${DAY}`,
      `two.sk ${NEXT}`,
    ]);
    expect(run.of('site:done')).toMatchObject([{ fetched: 3, failed: 1 }]);
    // That channel-day's own failure, with the grid's own error — not the pass's.
    expect(run.of('request:failed')).toEqual([]);
    expect(
      run
        .of('entry:failed')
        .map((event) => [event.channelId, event.day, errorMessage(event.error)]),
    ).toEqual([['one.sk', NEXT, 'timetable unreadable']]);
    expect(run.messages).toContain(`FAILED [loop] one.sk ${NEXT}: timetable unreadable`);
  });

  it('fails a channel-day the grid answers with no list, and counts them', async () => {
    const run = collect();

    await grab(
      [
        site(
          ({ weekday }) =>
            (weekday === 7
              ? undefined
              : [{ at: '08:00', minutes: 30, title: 'Loop' }]) as GridSlot[],
          {
            channels: [
              { siteId: 'one', xmltvId: 'one.sk' },
              { siteId: 'two', xmltvId: 'two.sk' },
            ],
            days: 2,
          },
        ),
      ],
      { cache: store(), now: NOW, timeZone: ZONE, reporter: run.reporter },
    );

    expect(run.of('entry:fetched').map((event) => `${event.channelId} ${event.day}`)).toEqual([
      `one.sk ${NEXT}`,
      `two.sk ${NEXT}`,
    ]);

    expect(
      run
        .of('entry:failed')
        .map((event) => [event.channelId, event.day, errorMessage(event.error)]),
    ).toEqual([
      ['one.sk', DAY, 'the grid answered undefined, not a list of slots'],
      ['two.sk', DAY, 'the grid answered undefined, not a list of slots'],
    ]);
  });

  it('notes a day the one before it failed for may be short of its first hours', async () => {
    const run = collect();
    const xml = await guide(
      [
        site(
          ({ weekday }) => {
            if (weekday === 7) throw new Error('timetable unreadable');

            return [{ at: '08:00', minutes: 30, title: 'Loop' }];
          },
          { days: 2 },
        ),
      ],
      { days: 2, reporter: run.reporter },
    );

    expect(run.of('site:note').map((event) => event.message)).toContain(
      `promo.sk ${NEXT}: nothing of ${DAY}'s past its midnight, as the grid could not say what is on it: timetable unreadable`,
    );
    expect(count(xml, '<title>Loop</title>')).toBe(1);
  });

  it('writes every channel-day though a request cuts its batches out of the list it was handed', async () => {
    const run = collect();
    const asked: string[][] = [];

    await guide(
      [
        defineGridSite({
          site: 'tvr.sk',
          channels: [
            { siteId: 'one', xmltvId: 'one.sk' },
            { siteId: 'two', xmltvId: 'two.sk' },
          ],
          days: 2,
          request: ({ channelDays }) => {
            while (channelDays.length > 0) {
              asked.push(
                channelDays.splice(0, 3).map(({ channel, day }) => `${channel.xmltvId} ${day}`),
              );
            }

            return Promise.resolve(WEEK);
          },
          grid: ({ weekday, payload }) => payload[String(weekday)] ?? [],
        }),
      ],
      { days: 2, reporter: run.reporter },
    );

    expect(asked.flat()).toHaveLength(4);
    expect(run.of('entry:fetched').map((event) => event.programmes)).toEqual([1, 1, 1, 1]);
    expect(run.of('stream:gaps')).toEqual([]);
  });

  it('says what is wrong with a slot the day before files into the first day, as that day', async () => {
    const run = collect();

    await guide(
      [
        site(({ weekday }) =>
          weekday === 6
            ? [
                { at: '22:00', minutes: 0, title: 'Its own' },
                { at: '25:30', minutes: 0, title: 'Night' },
              ]
            : [],
        ),
      ],
      { reporter: run.reporter },
    );

    // Saturday's own slot is Saturday's to say, and Saturday is not written.
    expect(run.of('site:warning').map((event) => event.message)).toEqual([
      `promo.sk ${SATURDAY}: "Night" left out: it runs 0 minutes, where a slot runs more than none and a day at most`,
    ]);
  });

  it('says nothing about a slot filed into a day that is not written', async () => {
    const run = collect();

    await guide(
      [
        site(({ weekday }) =>
          weekday === 7
            ? [{ at: '25:30', minutes: 30, title: 'Late', desc: 42 as unknown as string }]
            : [],
        ),
      ],
      { reporter: run.reporter },
    );

    // Monday, where it would be filed, is past the window.
    expect(run.of('site:warning')).toEqual([]);
  });

  it('leaves out a slot that cannot be read, and writes the rest', async () => {
    const run = collect();
    const throwing = Object.defineProperty({ minutes: 30, title: 'Getter' }, 'at', {
      enumerable: true,
      get() {
        throw new Error('no time for you');
      },
    });
    const bare = Object.assign(Object.create(null) as object, { minutes: 30, title: 'Bare' });
    const slots = [
      throwing,
      { at: bare, minutes: 30, title: 'An object for a time' },
      { ...bare, at: '09:00' },
      { at: '10:00', minutes: 30, title: 'Placed' },
    ] as unknown as GridSlot[];
    const xml = await guide([site(() => slots)], { reporter: run.reporter });

    expect(run.of('site:warning').map((event) => event.message)).toEqual([
      `promo.sk ${DAY}: left out a slot that cannot be read: no time for you`,
      `promo.sk ${DAY}: "An object for a time" left out: its at, [something that cannot be read], is no time of day`,
    ]);
    expect(xml).toContain('<title>Bare</title>');
    expect(xml).toContain('<title>Placed</title>');
  });

  it('takes TData alone without a request, as every adapter does', () => {
    interface Data {
      lcn: number;
    }

    defineGridSite<Data>({
      site: 'loop',
      channels: [],
      grid: ({ channel, payload }) => {
        expectTypeOf(channel.data).toEqualTypeOf<Data | undefined>();
        expectTypeOf(payload).toEqualTypeOf<undefined>();

        return [];
      },
    });

    defineGridSite<Record<string, GridSlot[]>, Data>({
      site: 'tvr.sk',
      channels: [],
      request: () => Promise.resolve(WEEK),
      grid: ({ channel, weekday, payload }) => {
        expectTypeOf(channel.data).toEqualTypeOf<Data | undefined>();

        return payload[String(weekday)] ?? [];
      },
    });

    // @ts-expect-error -- a payload type with no request to give it
    defineGridSite<Record<string, GridSlot[]>, Data>({
      site: 'tvr.sk',
      channels: [],
      grid: () => [],
    });
  });

  describe('with a timetable the site publishes', () => {
    it('fetches it once a pass, as a basic site`s request, and hands it to every grid call', async () => {
      const source = await publishing(WEEK);
      const run = collect();
      const payloads: unknown[] = [];
      const site = defineGridSite({
        site: 'tvr.sk',
        channels: [
          { siteId: 'one', xmltvId: 'one.sk' },
          { siteId: 'two', xmltvId: 'two.sk' },
        ],
        days: 2,
        ky: { prefix: source.url, retry: 0 },
        async request({ http, channels, days }) {
          expect(channels.map((channel) => channel.xmltvId)).toEqual(['one.sk', 'two.sk']);
          expect(days).toEqual([DAY, NEXT]);

          return http.get('week.json').json<Record<string, GridSlot[]>>();
        },
        grid: ({ weekday, payload }) => {
          // Typed from what `request` returns.
          expectTypeOf(payload).toEqualTypeOf<Record<string, GridSlot[]>>();
          payloads.push(payload);

          return payload[String(weekday)] ?? [];
        },
      });
      const xml = await guide([site], { days: 2, reporter: run.reporter });

      expect(source.asked()).toBe(1);
      // Two channels' Sunday and Monday, and each one's Saturday before them.
      expect(payloads).toHaveLength(6);
      expect(new Set(payloads).size).toBe(1);
      expect(count(xml, '<title>Nedeľa</title>')).toBe(2);
      expect(count(xml, '<title>Pondelok</title>')).toBe(2);
      expect(run.of('site:done')).toMatchObject([
        { requests: 1, fetched: 4, requestsBy: { request: { requests: 1 } } },
      ]);
    });

    it('counts a paced call in it without a label as `paced`, as a basic request does', async () => {
      const source = await publishing(WEEK);
      const run = collect();

      await guide(
        [
          defineGridSite({
            site: 'tvr.sk',
            channels: [{ siteId: 'tvr', xmltvId: 'tvr.sk' }],
            ky: { prefix: source.url, retry: 0 },
            async request({ http, paced }) {
              const week = await http.get('week.json').json<Record<string, GridSlot[]>>();

              await paced(({ signal }) => http.get('extra.json', { signal }).json());

              return week;
            },
            grid: ({ weekday, payload }) => payload[String(weekday)] ?? [],
          }),
        ],
        { reporter: run.reporter },
      );

      expect(run.of('site:done')).toMatchObject([
        { requestsBy: { request: { requests: 1 }, paced: { requests: 1 } } },
      ]);
    });

    it('hands paced options on as a basic request does: refused when no object, a missing label paced', async () => {
      const source = await publishing(WEEK);
      const run = collect();
      const refusals: string[] = [];

      await guide(
        [
          defineGridSite({
            site: 'tvr.sk',
            channels: [{ siteId: 'tvr', xmltvId: 'tvr.sk' }],
            ky: { prefix: source.url, retry: 0 },
            async request({ http, paced }) {
              const extra = ({ signal }: { signal?: AbortSignal | undefined }) =>
                http.get('extra.json', { signal }).json();

              try {
                // Throws where it is called, as it does in a basic request.
                await paced(extra, 'detail' as never);
              } catch (error) {
                refusals.push(errorMessage(error));
              }
              try {
                // A label that is none, refused as in a basic request.
                await paced(extra, { label: null as unknown as string });
              } catch (error) {
                refusals.push(errorMessage(error));
              }

              // As a project without `exactOptionalPropertyTypes` may write it.
              await paced(extra, { label: undefined as unknown as string });

              return http.get('week.json').json<Record<string, GridSlot[]>>();
            },
            grid: ({ weekday, payload }) => payload[String(weekday)] ?? [],
          }),
        ],
        { reporter: run.reporter },
      );

      expect(refusals).toHaveLength(2);
      expect(refusals[0]).toContain('options are an object');
      expect(refusals[1]).toContain('null');
      expect(run.of('site:done')).toMatchObject([
        { requestsBy: { request: { requests: 1 }, paced: { requests: 1 } } },
      ]);
    });

    it('holds no cancelled run up with a request that does not listen', async () => {
      const stop = new AbortController();
      let asked = false;
      const began = Date.now();

      await grab(
        [
          defineGridSite({
            site: 'tvr.sk',
            channels: [{ siteId: 'tvr', xmltvId: 'tvr.sk' }],
            request: () => {
              asked = true;
              setTimeout(() => stop.abort(), 20);

              // Never settles, and takes no signal to be told.
              return new Promise<Record<string, GridSlot[]>>(() => undefined);
            },
            grid: () => [],
          }),
        ],
        { cache: store(), now: NOW, timeZone: ZONE, signal: stop.signal },
      ).catch(() => undefined);

      expect(asked).toBe(true);
      expect(Date.now() - began).toBeLessThan(2_000);
    });

    it('counts it under a requestLabel of the site`s own', async () => {
      const source = await publishing(WEEK);
      const run = collect();

      await guide(
        [
          defineGridSite({
            site: 'tvr.sk',
            channels: [{ siteId: 'tvr', xmltvId: 'tvr.sk' }],
            requestLabel: 'timetable',
            ky: { prefix: source.url, retry: 0 },
            request: ({ http }) => http.get('week.json').json<Record<string, GridSlot[]>>(),
            grid: ({ weekday, payload }) => payload[String(weekday)] ?? [],
          }),
        ],
        { reporter: run.reporter },
      );

      expect(Object.keys(run.of('site:done')[0]!.requestsBy)).toEqual(['timetable']);
    });

    it('fails every channel-day of the pass when it fails, and keeps what is cached', async () => {
      let status = 200;
      const source = await publishing(WEEK, () => status);
      const cache = store();
      const asked: string[] = [];
      const sites = [
        defineGridSite({
          site: 'tvr.sk',
          channels: [{ siteId: 'tvr', xmltvId: 'tvr.sk' }],
          days: 2,
          ky: { prefix: source.url, retry: 0 },
          request: ({ http }) => http.get('week.json').json<Record<string, GridSlot[]>>(),
          grid: ({ day, weekday, payload }) => {
            asked.push(day);

            return payload[String(weekday)] ?? [];
          },
        }),
      ];

      await guide(sites, { cache, days: 2 });
      status = 500;
      asked.length = 0;

      const run = collect();
      const xml = await guide(sites, { cache, days: 2, reporter: run.reporter });

      expect(asked).toEqual([]);
      expect(run.of('request:failed')).toMatchObject([{ entries: 2 }]);
      expect(run.of('site:done')).toMatchObject([{ fetched: 0, failed: 2 }]);
      // The last good timetable's days, still in the guide.
      expect(xml).toContain('<title>Nedeľa</title>');
      expect(xml).toContain('<title>Pondelok</title>');
    });

    it('is no request of the stream`s, which would refuse a site with both', () => {
      const site = defineGridSite({
        site: 'tvr.sk',
        channels: [],
        request: () => Promise.resolve(WEEK),
        grid: () => [],
      });

      expect('request' in site).toBe(false);
      expect(site.requestLabel).toBe('request');
    });

    it('leaves a grid without one no payload, and no label of its own', async () => {
      const payloads: unknown[] = [];
      const site = defineGridSite({
        site: 'loop',
        channels: [{ siteId: 'promo', xmltvId: 'promo.sk' }],
        grid: ({ payload }) => {
          // Typed as nothing, without a request to say otherwise.
          expectTypeOf(payload).toEqualTypeOf<undefined>();
          payloads.push(payload);

          return [];
        },
      });

      await guide([site]);

      expect(payloads).toEqual([undefined, undefined]);
      expect('requestLabel' in site).toBe(false);
    });
  });
});
