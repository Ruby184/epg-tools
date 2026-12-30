/**
 * A config module for the thread tests: what a site's worker imports to find
 * its site. Each site is one case in `test/thread.test.ts`.
 */

import { XmltvDate } from '../../src/xmltv/date.js';
import { defineConfig } from '../../src/config.js';
import type { SiteConfig } from '../../src/grabber/main.js';

/** An error as an HTTP client throws one: a name of its own, a code, and a cause. */
class HTTPError extends Error {
  override readonly name = 'HTTPError';
  readonly code = 'E_TEST';
}

const one = [{ xmltvId: 'one', siteId: '1' }];

/** A source answering at once, from no network: a site's call is made, and counted. */
const answering = {
  retry: 0,
  fetch: async () => new Response('{}', { headers: { 'content-type': 'application/json' } }),
};

const sites: SiteConfig<unknown>[] = [
  {
    // A programme in +0200, a note with data a thread cannot be handed, and
    // something remembered for the next run.
    site: 'offset.example',
    channels: one,
    ky: answering,
    async request({ http }) {
      return http.get('http://source.invalid/epg').json();
    },
    parseDay({ day, programme, log, state }) {
      log('parsed', { day, format: () => 'a function' });
      state.set('last', day);

      return [programme(XmltvDate.from(`${day.replaceAll('-', '')}200000 +0200`), 'Evening')];
    },
  },
  {
    // Its own channel list is a function; the run may have settled another.
    site: 'channels.example',
    channels: () => [{ xmltvId: 'own', siteId: 'own' }],
    ky: answering,
    async request({ http }) {
      return http.get('http://source.invalid/epg').json();
    },
    parseDay({ day, programme }) {
      return [programme(new Date(`${day}T06:00:00.000Z`), 'Morning')];
    },
  },
  {
    site: 'failing.example',
    channels: one,
    // Its one call refused by its client, with an error of the client's own.
    ky: {
      retry: 0,
      fetch: async () => {
        throw new HTTPError('Request failed with status code 503', {
          cause: new TypeError('fetch failed'),
        });
      },
    },
    async request({ http }) {
      return http.get('http://source.invalid/epg').json();
    },
    parseDay: () => [],
  },
  {
    // A request that remembers being asked, then waits until the run is
    // cancelled — what a cancelled site has to save on its way out.
    site: 'slow.example',
    channels: one,
    request: ({ signal, state }) => {
      state.set('asked', true);

      return new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    },
    parseDay: () => [],
  },
  {
    // Something of the site's own goes wrong outside anything awaited, and
    // takes its thread with it.
    site: 'crashing.example',
    channels: one,
    request: () => {
      setTimeout(() => {
        throw new Error('stray timer');
      }, 0);

      return new Promise(() => {});
    },
    parseDay: () => [],
  },
  {
    // The same, with nothing to say why: what it throws is no error at all.
    site: 'crashing-quietly.example',
    channels: one,
    request: () => {
      setTimeout(() => {
        throw undefined;
      }, 0);

      return new Promise(() => {});
    },
    parseDay: () => [],
  },
  {
    // A list that fails with what cannot be read: a cause whose getter throws.
    site: 'unreadable.example',
    channels: () => {
      throw Object.defineProperty(new Error('no lineup'), 'cause', {
        get() {
          throw new Error('no reading this');
        },
      });
    },
    request: async () => ({}),
    parseDay: () => [],
  },
  {
    // A failure whose cause no thread can be handed: a function in it.
    site: 'odd-cause.example',
    channels: one,
    async request() {
      throw new Error('the source said no', { cause: { status: 'busy', retry() {} } });
    },
    parseDay: () => [],
  },
  {
    // The same with an object of its own, which says why only in its fields.
    site: 'crashing-plainly.example',
    channels: one,
    request: () => {
      setTimeout(() => {
        throw { reason: 'out of cheese' };
      }, 0);

      return new Promise(() => {});
    },
    parseDay: () => [],
  },
  {
    // A note whose fields no thread can be handed, nor JSON written: a cycle,
    // and a function inside it.
    site: 'circular.example',
    channels: one,
    async request() {
      return {};
    },
    parseDay({ day, programme, log }) {
      const fields: Record<string, unknown> = { format: () => 'a function' };

      fields.self = fields;
      log('circular', fields);

      return [programme(new Date(`${day}T06:00:00.000Z`), 'Morning')];
    },
  },
  {
    // Three channels with nothing on.
    site: 'quiet.example',
    channels: ['one', 'two', 'three'].map((id) => ({ xmltvId: id, siteId: id })),
    async request() {
      return {};
    },
    parseDay: () => [],
  },
  {
    // A note with a field that throws as it is read, beside one no thread can
    // be handed.
    site: 'unreadable-note.example',
    channels: one,
    async request() {
      return {};
    },
    parseDay({ day, programme, log }) {
      log('unreadable', {
        format: () => 'a function',
        get title() {
          throw new Error('no reading this');
        },
      });

      return [programme(new Date(`${day}T06:00:00.000Z`), 'Morning')];
    },
  },
  {
    // One of its own dates in a note, beside what a thread can be handed and
    // JSON cannot keep, and more of what none can be handed remembered for the
    // next run.
    site: 'dated.example',
    channels: one,
    async request() {
      return {};
    },
    parseDay({ at, programme, log, state }) {
      log('prime time', {
        start: at('20:00'),
        cause: new TypeError('no end given'),
        seen: new Map([['one', 1]]),
        before: state.get('last'),
      });
      // Not what the types take, and what a site in JavaScript may pass.
      log('times', [at('20:00')] as never);
      log('next', at('20:00') as never);
      log('asking', new URL('http://source.invalid/epg?page=2') as never);
      log(at('20:00') as never);
      state.set('last', at('20:00'));
      state.set('next', new URL('http://source.invalid/epg?page=2'));

      return [programme(at('20:00'), 'Evening')];
    },
  },
];

export default defineConfig({ sites, output: 'guide.xml' });
