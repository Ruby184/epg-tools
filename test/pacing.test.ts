import { getEventListeners } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { KyInstance } from 'ky';
import { describe, expect, it, vi } from 'vitest';
import { CacheManager, MemoryCacheDriver } from '../src/cache/main.js';
import { openSession } from '../src/grabber/session.js';
import { retryAfterMs, sitePacing } from '../src/grabber/pacing.js';
import type { AnySiteConfig } from '../src/grabber/types.js';
import { emitter, type Emit } from '../src/core/events.js';
import { collect } from './reporting.js';

/** A site config with just enough on it for the pacing to be built. */
function site(overrides: Partial<AnySiteConfig> = {}): AnySiteConfig {
  return {
    site: 'example.tv',
    channels: [],
    async request() {
      return {};
    },
    parseDay: () => [],
    ...overrides,
  } as AnySiteConfig;
}

/**
 * A server whose answers are scripted per request, so a 429 followed by a 200
 * is deterministic rather than a matter of timing.
 */
async function scripted(answers: { status: number; headers?: Record<string, string> }[]): Promise<{
  url: string;
  hits: number;
  close(): void;
}> {
  let hits = 0;
  const server: Server = createServer((_request, response) => {
    const answer = answers[Math.min(hits, answers.length - 1)]!;
    hits++;
    response.writeHead(answer.status, answer.headers);
    response.end('{}');
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}/`,
    get hits() {
      return hits;
    },
    close: () => server.close(),
  };
}

/**
 * One request, its body discarded.
 *
 * Nothing here reads a response, and a body left unread keeps its stream open.
 * That matters because `afterResponse` makes ky clone the response: cancelling
 * one branch of the tee cannot release the source while the other is still
 * outstanding, so the pending cancellation is left for a later `abort()` to
 * reject — into nobody, which is an unhandled rejection and a failed run.
 *
 * `throwHttpErrors` is off because these tests are about what the pacing does
 * with a 4xx, not about the error ky would raise for one; that path reads the
 * body itself.
 */
async function hit(http: KyInstance, url: string): Promise<Response> {
  const response = await http.get(url, { retry: 0, throwHttpErrors: false });

  await response.body?.cancel();

  return response;
}

describe('sitePacing, let go of', () => {
  it('stops listening to the run’s signal, which may outlive the site', () => {
    const run = new AbortController();
    const pacing = sitePacing(
      { site: 'a.tv', channels: [], request: async () => ({}), parseDay: () => [] } as never,
      { signal: run.signal },
    );

    expect(getEventListeners(run.signal, 'abort')).toHaveLength(1);

    pacing.dispose();

    // What listened kept the site's config with it, its channels among it.
    expect(getEventListeners(run.signal, 'abort')).toHaveLength(0);
  });

  it('still ends a hold under way, for what waits behind it, holding the process for it no longer', async () => {
    const server = await scripted([{ status: 429 }]);

    try {
      const { http, queue, dispose } = sitePacing(site({ backoff: { fallbackMs: 40, maxMs: 40 } }));

      await hit(http, server.url);
      expect(queue.isPaused).toBe(true);

      // Let go of mid-hold, with a request a parse did not wait for behind it.
      dispose();

      const behind = queue.add(async () => 'answered');

      await expect(behind).resolves.toBe('answered');
      expect(queue.isPaused).toBe(false);
    } finally {
      server.close();
    }
  });

  it('holds the process for nothing a request after it asks to wait for', async () => {
    const server = await scripted([{ status: 429, headers: { 'retry-after': '600' } }]);
    // The hold's own timer, known by its length: process-wide counts of timers
    // take in whatever else is about.
    const HOLD_MS = 60_000;
    const set = vi.spyOn(globalThis, 'setTimeout');

    try {
      const { http, queue, dispose } = sitePacing(
        site({ backoff: { fallbackMs: HOLD_MS, maxMs: HOLD_MS } }),
      );

      dispose();

      // A request its parse did not wait for, answered after the site was
      // done: held, but on a timer that keeps nobody waiting.
      await hit(http, server.url);

      const holds = set.mock.calls
        .map((call, index) => ({ ms: call[1], handle: set.mock.results[index]?.value }))
        .filter((call) => call.ms === HOLD_MS);

      expect(queue.isPaused).toBe(true);
      expect(holds).toHaveLength(1);
      expect((holds[0]!.handle as NodeJS.Timeout).hasRef()).toBe(false);
      clearTimeout(holds[0]!.handle as NodeJS.Timeout);
      queue.clear();
    } finally {
      set.mockRestore();
      server.close();
    }
  });
});

describe('retryAfterMs', () => {
  it('reads delta-seconds', () => {
    expect(retryAfterMs('30')).toBe(30_000);
    expect(retryAfterMs('0')).toBe(0);
    expect(retryAfterMs(' 2 ')).toBe(2000);
  });

  it('reads an HTTP date, relative to now', () => {
    const now = Date.parse('2026-08-21T12:00:00.000Z');
    expect(retryAfterMs('Fri, 21 Aug 2026 12:00:30 GMT', now)).toBe(30_000);
    // A date already past asks for no wait at all, not a negative one.
    expect(retryAfterMs('Fri, 21 Aug 2026 11:59:00 GMT', now)).toBe(0);
  });

  it('says nothing for a header that says nothing', () => {
    expect(retryAfterMs(null)).toBeUndefined();
    expect(retryAfterMs('')).toBeUndefined();
    expect(retryAfterMs('soon')).toBeUndefined();
    // `Number('   ')` is 0, which would pass for "retry immediately".
    expect(retryAfterMs('   ')).toBeUndefined();
    expect(retryAfterMs('\n')).toBeUndefined();
  });
});

describe('sitePacing', () => {
  it('holds the whole queue on a 429, then releases it with its tasks intact', async () => {
    const server = await scripted([{ status: 429 }]);

    try {
      const report = collect();
      // Stamped from inside the reporter, which runs in the same tick as
      // the hold's timer is scheduled. Reading the clock after the request
      // instead would time from somewhere in the middle of the hold — the
      // response still has to make its way back — and call a hold that worked
      // too short.
      let heldFrom = 0;
      const { queue, http, dispose } = sitePacing(
        site({ backoff: { fallbackMs: 60, maxMs: 60 } }),
        {
          emit: emitter({
            reporter: (event) => {
              report.reporter(event);

              if (event.type === 'pacing:held') {
                heldFrom = Date.now();
              }
            },
          }),
        },
      );

      const ran: string[] = [];
      let openGate = (): void => {};
      const gate = new Promise<void>((resolve) => {
        openGate = resolve;
      });

      // One task holds the single concurrency slot, so the other two are still
      // waiting their turn when the source objects — which is the case that
      // matters: a hold must not lose them.
      const held = queue.add(async () => {
        await gate;
        ran.push('gate');
      });
      const waiting = [queue.add(() => void ran.push('a')), queue.add(() => void ran.push('b'))];

      await hit(http, server.url);

      expect(queue.isPaused).toBe(true);
      expect(queue.size).toBe(2); // still queued, not thrown away
      expect(report.messages).toContain('[example.tv] HTTP 429: holding requests for 60ms');

      openGate();
      await Promise.all([held, ...waiting]);

      // They ran, and only once the hold was over.
      expect(ran).toEqual(['gate', 'a', 'b']);
      expect(Date.now() - heldFrom).toBeGreaterThanOrEqual(60);
      expect(queue.isPaused).toBe(false);
      dispose();
    } finally {
      server.close();
    }
  });

  it('takes the wait from Retry-After, capped by maxMs', async () => {
    const server = await scripted([{ status: 429, headers: { 'retry-after': '600' } }]);

    try {
      const report = collect();
      const { http, dispose } = sitePacing(site({ backoff: { maxMs: 40 } }), {
        emit: emitter({ reporter: report.reporter }),
      });

      await hit(http, server.url);

      // Ten minutes is what it asked for; a grab is not sitting still for that.
      expect(report.messages).toContain('[example.tv] HTTP 429: holding requests for 40ms');
      // Said beside what it was given, so a reader knows it was cut short.
      expect(report.of('pacing:held')).toEqual([
        expect.objectContaining({ status: 429, ms: 40, retryAfterMs: 600_000 }),
      ]);
      dispose();
    } finally {
      server.close();
    }
  });

  it('says a hold made longer, rather than one begun', async () => {
    // The second asks for longer than is left of the first: one hold, longer.
    const server = await scripted([
      { status: 429 },
      { status: 429, headers: { 'retry-after': '5' } },
    ]);

    try {
      const report = collect();
      const { http, dispose } = sitePacing(site({ backoff: { fallbackMs: 2_000 } }), {
        emit: emitter({ reporter: report.reporter }),
      });

      await hit(http, server.url);
      await hit(http, server.url);

      const [begun, longer] = report.of('pacing:held');

      expect(begun).not.toHaveProperty('lengthened');
      expect(longer).toMatchObject({ ms: 5_000, retryAfterMs: 5_000, lengthened: true });
      expect(report.messages).toContain(
        '[example.tv] HTTP 429: holding requests longer, for 5000ms from now',
      );
      dispose();
    } finally {
      server.close();
    }
  });

  it('refuses an emit that says nothing of what it wants, before a grab could throw on it', () => {
    // As a JavaScript caller would hand it: a function, and nothing more.
    const plain = ((): void => {}) as unknown as Emit;

    expect(() => sitePacing(site(), { emit: plain })).toThrow(
      /emit with no hears: make it with emitter/,
    );
  });

  it('says the source asked for nothing, where it sent no Retry-After', async () => {
    const server = await scripted([{ status: 503 }]);

    try {
      const report = collect();
      const { http, dispose } = sitePacing(site({ backoff: { fallbackMs: 30 } }), {
        emit: emitter({ reporter: report.reporter }),
      });

      await hit(http, server.url);

      const [held] = report.of('pacing:held');

      expect(held).toMatchObject({ status: 503, ms: 30 });
      expect(held).not.toHaveProperty('retryAfterMs');
      dispose();
    } finally {
      server.close();
    }
  });

  it('counts a call made outside any context as the site’s own requests', async () => {
    const session = openSession(
      site({
        requestLabel: 'listings',
        ky: { retry: 0, fetch: async () => new Response('{}') },
      }),
      new CacheManager({ driver: new MemoryCacheDriver() }),
    );

    try {
      await session.http.get('http://example.invalid/epg');

      expect(Object.keys(session.requestsBy)).toEqual(['listings']);
    } finally {
      session.pacing.dispose();
    }
  });

  it('tells the clock how long a request waited behind a hold, and no longer', async () => {
    const server = await scripted([{ status: 429 }, { status: 200 }]);
    const session = openSession(
      site({ backoff: { fallbackMs: 40 } }),
      new CacheManager({ driver: new MemoryCacheDriver() }),
    );

    try {
      session.clock.turn(true);
      await session.send(() => hit(session.pacing.http, server.url), { label: 'request' });
      // Held: this one waits behind it for the forty milliseconds.
      await session.send(() => hit(session.pacing.http, server.url), { label: 'request' });
      const { held } = session.clock.spent();

      // Nothing waiting, so nothing more held up — though the hold says nothing
      // of that, and a timer that runs late on a busy machine is no failure.
      await new Promise((resolve) => setTimeout(resolve, 30));

      expect(held).toBeGreaterThanOrEqual(30);
      expect(session.clock.spent().held).toBe(held);
    } finally {
      session.pacing.dispose();
      server.close();
    }
  });

  it('tells the clock the run was cancelled, so what it dropped waits no more', async () => {
    const run = new AbortController();
    const session = openSession(site(), new CacheManager({ driver: new MemoryCacheDriver() }), {
      signal: run.signal,
    });

    try {
      session.clock.turn(true);
      // Local work waiting for a slot, which the cancel drops.
      session.clock.queued();
      run.abort();
      const { queued } = session.clock.spent();

      await new Promise((resolve) => setTimeout(resolve, 30));

      expect(session.clock.spent().queued).toBe(queued);
    } finally {
      session.pacing.dispose();
    }
  });

  it('tells the clock a request ky retries after a 429 was held, not out to the source', async () => {
    const server = await scripted([{ status: 429 }, { status: 200 }]);
    const session = openSession(
      site({ backoff: { fallbackMs: 60 } }),
      new CacheManager({ driver: new MemoryCacheDriver() }),
    );

    try {
      session.clock.turn(true);
      // One request, retried by ky itself: what a site asking one at a time does.
      await session.send(
        async () => {
          const response = await session.pacing.http.get(server.url, {
            retry: { limit: 1, delay: () => 60 },
          });

          await response.body?.cancel();
        },
        { label: 'request' },
      );

      expect(server.hits).toBe(2);
      expect(session.clock.spent().held).toBeGreaterThanOrEqual(50);
    } finally {
      session.pacing.dispose();
      server.close();
    }
  });

  it('tells the clock of a run cancelled before the site was set up', async () => {
    const run = new AbortController();

    run.abort();

    const session = openSession(site(), new CacheManager({ driver: new MemoryCacheDriver() }), {
      signal: run.signal,
    });

    try {
      session.clock.turn(true);
      // Dropped the moment it is asked: nothing waits.
      session.clock.queued();
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(session.clock.spent().queued).toBe(0);
    } finally {
      session.pacing.dispose();
    }
  });

  it('tells the clock how long its own rate limit held a request back', async () => {
    const session = openSession(
      site({ rateLimit: { requests: 1, perMs: 250 } }),
      new CacheManager({ driver: new MemoryCacheDriver() }),
    );

    try {
      session.clock.turn(true);
      // Two at once: the second waits for the window.
      await Promise.all([
        session.send(async () => {}, { label: 'request' }),
        session.send(async () => {}, { label: 'request' }),
      ]);

      expect(session.clock.spent().rateLimit).toBeGreaterThanOrEqual(40);
    } finally {
      session.pacing.dispose();
    }
  });

  it('halves concurrency on a slow-down and gives it back on clean responses', async () => {
    const server = await scripted([
      { status: 429 },
      ...Array.from({ length: 10 }, () => ({ status: 200 })),
    ]);

    try {
      const { queue, http, dispose } = sitePacing(
        site({ concurrency: 4, backoff: { fallbackMs: 1, maxMs: 1 } }),
      );

      await hit(http, server.url);
      expect(queue.concurrency).toBe(2);

      // Recovery is one at a time, and only after a clean stretch.
      for (let i = 0; i < 9; i++) {
        await http.get(server.url, { retry: 0 });
      }

      expect(queue.concurrency).toBe(2);
      await http.get(server.url, { retry: 0 });
      expect(queue.concurrency).toBe(3);
      dispose();
    } finally {
      server.close();
    }
  });

  it('charges one concurrency penalty per hold, not one per response', async () => {
    const server = await scripted([{ status: 429 }]);

    try {
      const { queue, http, dispose } = sitePacing(
        site({ concurrency: 8, backoff: { fallbackMs: 200, maxMs: 200 } }),
      );

      // Four requests in flight together are told off together: one violation,
      // one penalty. Halving per response would leave concurrency at 1, and
      // then charge 30 clean responses to climb back.
      await Promise.all(Array.from({ length: 4 }, () => hit(http, server.url)));

      expect(server.hits).toBe(4);
      expect(queue.concurrency).toBe(4);
      dispose();
    } finally {
      server.close();
    }
  });

  it('leaves the queue alone when backoff is off', async () => {
    const server = await scripted([{ status: 429 }]);

    try {
      const { queue, http, dispose } = sitePacing(site({ backoff: false }));

      await hit(http, server.url);

      expect(queue.isPaused).toBe(false);
      dispose();
    } finally {
      server.close();
    }
  });

  it('drops a hold when the run is cancelled, without sending what it held', async () => {
    const server = await scripted([{ status: 429, headers: { 'retry-after': '600' } }]);

    try {
      const controller = new AbortController();
      const { queue, http, dispose } = sitePacing(site({ backoff: { maxMs: 30_000 } }), {
        signal: controller.signal,
      });

      await hit(http, server.url);
      expect(queue.isPaused).toBe(true);

      // Queued the way a grab queues: with a signal of the task's own following
      // the run's, which is what takes it out of the queue.
      let sent = 0;
      const queued = queue
        .add(async () => void sent++, { signal: AbortSignal.any([controller.signal]) })
        .catch(() => 'dropped');

      expect(queue.size).toBe(1);

      controller.abort(new Error('cancelled'));

      // Left paused on purpose: starting it here would hand out the very task
      // the cancel is dropping, because this listener runs before the task's own
      // signal is aborted.
      expect(await queued).toBe('dropped');
      expect(queue.isPaused).toBe(true);
      expect(queue.size).toBe(0);
      // A paused queue with tasks in it never reaches idle, so a cancelled run
      // in the middle of a hold would otherwise wait out the whole 30 seconds.
      await queue.onIdle();
      expect(sent).toBe(0);
      dispose();
    } finally {
      server.close();
    }
  });

  it('rate-limits by a sliding window, reporting when it is waiting', async () => {
    const report = collect();
    const { queue, dispose } = sitePacing(site({ rateLimit: { requests: 2, perMs: 80 } }), {
      emit: emitter({ reporter: report.reporter }),
    });

    const started: number[] = [];
    const began = Date.now();
    await Promise.all(
      Array.from({ length: 4 }, () => queue.add(() => void started.push(Date.now() - began))),
    );

    expect(started).toHaveLength(4);
    // Two through at once, the rest only after the window moves on.
    expect(started[2]!).toBeGreaterThanOrEqual(70);
    expect(report.messages).toContain('[example.tv] rate limit reached, waiting for the window');
    dispose();
  });
});
