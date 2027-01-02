/**
 * How a site's requests are paced, and what happens when the source says stop.
 *
 * The queue and the HTTP client are built together because they have to talk:
 * a `429 Too Many Requests` is not news about one request, it is news about
 * the site, and the only useful reaction is to stop sending — which the client
 * cannot do on its own and the queue cannot know to do.
 */

import type { KyInstance } from 'ky';
import PQueue from 'p-queue';
import { silent, type Emit } from '../core/events.js';
import { siteHttp } from './channels.js';
import type { SiteClock } from './clock.js';
import type { AnySiteConfig, SiteBackoff } from './types.js';

const DEFAULT_BACKOFF: Required<SiteBackoff> = {
  // The two statuses that carry `Retry-After`, and the two a grabber meets:
  // asked too often, or the source is briefly unavailable.
  statuses: [429, 503],
  fallbackMs: 5_000,
  maxMs: 60_000,
  adapt: true,
};

/** The statuses a site's `backoff` holds it for — none, where it is off. */
export function heldFor(backoff: false | SiteBackoff | undefined): readonly number[] {
  return backoff === false ? [] : (backoff?.statuses ?? DEFAULT_BACKOFF.statuses);
}

/**
 * Clean responses in a row before the concurrency lost to a slow-down is given
 * back, one at a time — additive increase after a multiplicative decrease, so
 * recovery is slower than the retreat was.
 */
const RECOVER_AFTER = 10;

/**
 * `Retry-After` in milliseconds: the header is either delta-seconds or an HTTP
 * date, and a source that sends something else has said nothing useful.
 */
export function retryAfterMs(
  header: string | null | undefined,
  now = Date.now(),
): number | undefined {
  // Trimmed first: `Number('   ')` is 0, which would read a header that says
  // nothing as "retry immediately" and skip the fallback wait entirely.
  const value = header?.trim();

  if (!value) {
    return undefined;
  }

  const seconds = Number(value);

  if (Number.isFinite(seconds)) {
    return Math.max(0, seconds * 1000);
  }

  const date = Date.parse(value);

  return Number.isNaN(date) ? undefined : Math.max(0, date - now);
}

export interface SitePacing {
  /**
   * The site's request queue: its concurrency, spacing and rate limit.
   *
   * A task of it is one call's turn at the source and no more — not the work
   * the response is for, nor a planned request's own code, which holds nothing
   * here. That is what lets a request or a `parseDay` make calls of its own
   * without waiting on a slot it is sitting in.
   */
  queue: PQueue;
  /** Its HTTP client, which reports a slow-down to the queue. */
  readonly http: KyInstance;
  /**
   * The same client without that report, for a caller that makes it itself
   * with {@link heard} — the site's session, which has to before the slot an
   * answer arrived through is let go of, where ky's `afterResponse` would come
   * a good few turns of the event loop later. One or the other: a response
   * told of twice would hold the site twice over.
   */
  client: KyInstance;
  /**
   * Tell the queue what the source answered, and hand the answer back: a
   * slow-down holds it, a clean answer counts toward recovering. Told while
   * the answer still holds its slot, so a `429` holds the site before the next
   * call can take it.
   */
  heard(response: Response): Response;
  /**
   * Let go of the site: a hold still pending keeps the process alive no longer
   * — a run that has finished must not be kept alive by a timer counting down
   * a minute — though it still ends, and lets go of a request a parse did not
   * wait for; and the run's signal is listened to no more.
   */
  dispose(): void;
}

/** The queue for one site: how many requests at once, and how often. */
function requestQueue(config: AnySiteConfig): PQueue {
  const concurrency = config.concurrency ?? 1;
  const { rateLimit } = config;

  if (!rateLimit) {
    return new PQueue({ concurrency });
  }

  return new PQueue({
    concurrency,
    interval: rateLimit.perMs,
    intervalCap: rateLimit.requests,
    // A fixed window lets a burst straddle its boundary — the whole allowance
    // at :59.999 and again at :00.000 is twice the rate over the interval the
    // source is counting. (It makes no difference at one request per window,
    // where the two windows agree.)
    strict: rateLimit.strict ?? true,
  });
}

export function sitePacing(
  config: AnySiteConfig,
  options: {
    signal?: AbortSignal;
    /** Say what the queue did — see `core/events.ts`. */
    emit?: Emit;
    /** Told when the site is held, or waits on its `rateLimit` — see `msBy`. */
    clock?: SiteClock;
  } = {},
): SitePacing {
  // Said here rather than by the queue's own listener mid-grab, where a throw
  // ends the process: an `emit` from a JavaScript caller, or a cast, may be a
  // plain function, which says nothing of what is wanted. Asked by `in`, so a
  // run's set is not taken before the run asks for it.
  if (options.emit !== undefined && !('hears' in options.emit)) {
    throw new TypeError(
      `sitePacing for ${config.site} was given an emit with no hears: make it with emitter({ reporter })`,
    );
  }

  const emit = options.emit ?? silent;
  const queue = requestQueue(config);
  const backoff = config.backoff === false ? undefined : { ...DEFAULT_BACKOFF, ...config.backoff };
  const ceiling = queue.concurrency;

  let timer: NodeJS.Timeout | undefined;
  /** Whether the site is done with this — see `dispose`. */
  let disposed = false;
  let holdingUntil = 0;
  let clean = 0;

  const release = (): void => {
    timer = undefined;
    holdingUntil = 0;
    options.clock?.held(false);
    queue.start();
  };

  /** Whether a hold is currently running, i.e. this 429 is not the first of it. */
  const holding = (): boolean => Date.now() < holdingUntil;

  /**
   * Stop starting requests for a while. What is already in flight is left
   * alone — it is a response, not a mistake — and nothing is dropped: the
   * queue keeps its tasks and hands them out again on release.
   */
  const hold = (ms: number, status: number, asked: number | undefined): void => {
    const now = Date.now();
    const until = now + ms;

    // A longer hold already covers this one; two 429s in flight together must
    // not shorten the wait to the second one's.
    if (until <= holdingUntil) {
      return;
    }

    // Said, so that one hold made longer is not read as two.
    const lengthened = now < holdingUntil;

    holdingUntil = until;
    clearTimeout(timer);
    queue.pause();
    options.clock?.held(true);
    emit({
      type: 'pacing:held',
      site: config.site,
      status,
      ms: Math.round(ms),
      ...(asked === undefined ? {} : { retryAfterMs: Math.round(asked) }),
      ...(lengthened ? { lengthened: true } : {}),
    });
    // Deliberately not unref'd: a run in the middle of a hold has to stay
    // alive, or the process would exit with the guide half grabbed. Save once
    // the site is let go of: a hold then is a request its parse did not wait
    // for, which nothing waits on either — and which a cancel, no longer
    // listened for, would not end.
    timer = setTimeout(release, ms);

    if (disposed) {
      timer.unref();
    }
  };

  const client = siteHttp(config, options.signal);

  const heard = (response: Response): Response => {
    if (backoff === undefined) {
      return response;
    }

    if (backoff.statuses.includes(response.status)) {
      clean = 0;

      // Concurrency the source has just told us was too much. Nothing to give
      // back at 1, which is the default — this is for sites configured to run
      // several requests at a time.
      //
      // Once per hold, not once per response: several requests in flight
      // together are told off together, and halving for each of them would
      // take a site from 8 to 1 over one violation — then charge it ten clean
      // responses per step to climb back.
      if (backoff.adapt && queue.concurrency > 1 && !holding()) {
        queue.concurrency = Math.max(1, Math.floor(queue.concurrency / 2));
        emit({ type: 'pacing:slowed', site: config.site, concurrency: queue.concurrency });
      }

      // What the source asked for, said beside what it is given.
      const asked = retryAfterMs(response.headers.get('retry-after'));

      hold(Math.min(asked ?? backoff.fallbackMs, backoff.maxMs), response.status, asked);

      return response;
    }

    if (backoff.adapt && response.ok && queue.concurrency < ceiling && ++clean >= RECOVER_AFTER) {
      clean = 0;
      queue.concurrency += 1;
      emit({ type: 'pacing:recovered', site: config.site, concurrency: queue.concurrency });
    }

    return response;
  };

  // Only ever fires for a site that is paced, and it is the one thing a
  // `rateLimit` gives no other sign of. `addEventListener` rather than `on`:
  // p-queue 10 is an `EventTarget`.
  queue.addEventListener('rateLimit', () => {
    options.clock?.rateLimited(true);

    // Twice a window, for a site paced tight.
    if (emit.hears.has('pacing:rateLimit')) {
      emit({ type: 'pacing:rateLimit', site: config.site, waiting: true });
    }
  });
  queue.addEventListener('rateLimitCleared', () => {
    options.clock?.rateLimited(false);

    if (emit.hears.has('pacing:rateLimit')) {
      emit({ type: 'pacing:rateLimit', site: config.site, waiting: false });
    }
  });

  // A cancelled run must not sit out the rest of a hold — the timer is not
  // unref'd, so it would hold the process open — and must not resume either.
  // Resuming would *send* what the cancel is dropping: this listener is
  // registered when the site is set up and p-queue's are registered as each
  // task is added, so this one runs first and starting the queue here would
  // hand out tasks that are about to be removed. The hold is dropped and the
  // queue left paused; each task takes itself out of it, and an emptied queue
  // reaches idle whether it is paused or not.
  const cancelled = (): void => {
    clearTimeout(timer);
    timer = undefined;
    holdingUntil = 0;
    options.clock?.cancelled();
  };

  options.signal?.addEventListener('abort', cancelled, { once: true });

  // Cancelled before the site was even set up — a thread told so as it read
  // its config — which no listener added now will hear.
  if (options.signal?.aborted) {
    cancelled();
  }

  /** {@link SitePacing.http}, made once asked for: a site's session reports with `heard`. */
  let http: KyInstance | undefined;

  return {
    queue,
    // A site with `backoff: false` gets the plain client. Not merely to save
    // the comparison the hook would begin with: ky clones a response so that
    // a hook may read it, and a clone left unread is a stream held open — a
    // cost for nothing, on a site that has said it does not want any of this.
    get http() {
      return (http ??=
        backoff === undefined
          ? client
          : client.extend({
              hooks: {
                afterResponse: [
                  ({ response }): void => {
                    heard(response);
                  },
                ],
              },
            }));
    },
    client,
    heard,
    // And let go of the run's signal, which may outlive the site by a while:
    // what listens to it keeps all of this — the site's config, its channels
    // among it — for as long as it does.
    dispose: () => {
      disposed = true;
      // A hold under way still ends, and lets go of what it holds back — a
      // request a parse did not wait for, which would otherwise wait for ever —
      // but keeps nothing alive for it.
      timer?.unref();
      options.signal?.removeEventListener('abort', cancelled);
    },
  };
}
