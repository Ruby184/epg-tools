import { test } from 'vitest';
import { CacheManager, MemoryCacheDriver } from '../src/cache/main.js';
import type { SiteConfig } from '../src/grabber/types.js';
import { generateGuide } from '../src/merge/main.js';
import type { BuildGuideOptions } from '../src/merge/types.js';
import { speedup, TIMEOUT, tracked } from './harness.js';
import { makeGuide } from './fixture.js';

/**
 * A whole guide, as `epg build` and `epg serve` make one: read from the cache,
 * merged, shaped and written — where the writer's own benchmark is the last of
 * those alone. From memory rather than disk, so what is measured is this
 * package's work and not the drive's.
 */
const DAYS = 7;
const guide = makeGuide(50, DAYS, 24); // 50 channels × 7 days × 24 = 8,400 programmes
const days = Array.from({ length: DAYS }, (_, day) =>
  guide.programmes[day * 24]!.start.toISOString().slice(0, 10),
);

const site: SiteConfig<unknown> = {
  site: 'example.tv',
  channels: guide.channels.map((channel) => ({
    xmltvId: channel.id,
    siteId: channel.id,
    name: channel.displayName[0]!.value,
  })),
  request: async () => ({}),
  parseDay: () => [],
};

const cache = new CacheManager({ driver: new MemoryCacheDriver() });

// A channel-day an entry, as a grab files them.
for (const channel of guide.channels) {
  for (const day of days) {
    await cache.write(
      { site: site.site, channelId: channel.id, day },
      guide.programmes.filter(
        (programme) =>
          programme.channel === channel.id && programme.start.toISOString().startsWith(day),
      ),
      { grabbedAt: `${days[0]}T00:00:00.000Z` },
    );
  }
}

const options: BuildGuideOptions = {
  sites: [site],
  cache,
  now: new Date(`${days[0]}T06:00:00.000Z`),
  startDay: days[0]!,
  days: DAYS,
  timeZone: 'UTC',
};

async function generate(extra: Partial<BuildGuideOptions> = {}): Promise<void> {
  for await (const _chunk of generateGuide({ ...options, ...extra })) {
    // consume
  }
}

test(
  `generate a guide (${guide.channels.length} channels × ${DAYS} days, ${guide.programmes.length} programmes)`,
  { timeout: TIMEOUT },
  async ({ annotate, bench }) => {
    const results = await bench.compare(
      ...tracked(bench, 'epg-tools generateGuide', async () => {
        await generate();
      }),
      ...tracked(bench, 'epg-tools generateGuide (profile: tvheadend)', async () => {
        await generate({ profile: 'tvheadend' });
      }),
      // Every programme carries an extension here, so every one is shaped —
      // the most a document without them can cost.
      ...tracked(bench, 'epg-tools generateGuide (extensions: false)', async () => {
        await generate({ extensions: false });
      }),
    );

    await speedup(annotate, results, 'epg-tools generateGuide', [
      'epg-tools generateGuide (profile: tvheadend)',
      'epg-tools generateGuide (extensions: false)',
    ]);
  },
);
