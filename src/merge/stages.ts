/**
 * Stages a guide's batches go through on their way to a reader, and
 * {@link through}, which puts them one after another.
 *
 * Each export makes a stage — a function of a source, handing back what the
 * source becomes — set up with what it needs, so a pipeline reads as the list
 * of what is done to the batches, in order:
 *
 * ```ts
 * through(guide.batches(), channelsIn(asked), within(from, to), shaped(shaping), byChannel());
 * ```
 *
 * A stage is also what `stream.compose` and `pipeline` take, as it is.
 *
 * Over batches rather than programmes because a stage costs an async step for
 * each thing it is handed: about 300 ns a programme, a few percent of writing
 * one, where over a channel-day's worth at a time it costs nothing measurable.
 * A stage with nothing to do hands its source back untouched, and costs no step
 * at all.
 */

import { shapeChannel, shapeProgramme, type Shaping } from '../xmltv/shape.js';
import type { XmltvChannel, XmltvProgramme } from '../xmltv/types.js';
import type { GuideBatch } from './guide.js';

/** What a source becomes: a function of it, which is what `stream.compose` takes too. */
export type Stage<In, Out> = (source: AsyncIterable<In>) => AsyncIterable<Out>;

/**
 * `source` through each of the stages, in the order given. Not `pipe`, which
 * is Node's for streams, and whose `pipeline` a stage also goes into as it is.
 */
export function through<A, B>(source: AsyncIterable<A>, ab: Stage<A, B>): AsyncIterable<B>;
export function through<A, B, C>(
  source: AsyncIterable<A>,
  ab: Stage<A, B>,
  bc: Stage<B, C>,
): AsyncIterable<C>;
export function through<A, B, C, D>(
  source: AsyncIterable<A>,
  ab: Stage<A, B>,
  bc: Stage<B, C>,
  cd: Stage<C, D>,
): AsyncIterable<D>;
export function through<A, B, C, D, E>(
  source: AsyncIterable<A>,
  ab: Stage<A, B>,
  bc: Stage<B, C>,
  cd: Stage<C, D>,
  de: Stage<D, E>,
): AsyncIterable<E>;
export function through(
  source: AsyncIterable<unknown>,
  ...stages: Stage<unknown, unknown>[]
): AsyncIterable<unknown> {
  return stages.reduce((through, stage) => stage(through), source);
}

/** Only the batches of these channels, by the ids the guide writes. */
export function channelsIn(ids: ReadonlySet<string>): Stage<GuideBatch, GuideBatch> {
  return async function* (batches) {
    for await (const batch of batches) {
      if (ids.has(batch.channel.id)) {
        yield batch;
      }
    }
  };
}

/**
 * Each batch's programmes narrowed to those on in a stretch: starting before
 * `to`, and with a stop — a start, with none — after `from`. Either end left
 * out is no end; both left out, nothing to narrow.
 */
export function within(
  from: Date | undefined,
  to: Date | undefined,
): Stage<GuideBatch, GuideBatch> {
  if (from === undefined && to === undefined) {
    return (batches) => batches;
  }

  const after = from?.getTime() ?? Number.NEGATIVE_INFINITY;
  const before = to?.getTime() ?? Number.POSITIVE_INFINITY;

  return async function* (batches) {
    for await (const batch of batches) {
      yield {
        ...batch,
        programmes: batch.programmes.filter((programme) => {
          const start = programme.start.getTime();

          return start < before && (programme.stop?.getTime() ?? start) > after;
        }),
      };
    }
  };
}

/**
 * Each batch as a document shaped by `shaping` has it — channel and programmes
 * alike — or as it came, with nothing to shape.
 */
export function shaped(shaping: Shaping | undefined): Stage<GuideBatch, GuideBatch> {
  if (shaping === undefined) {
    return (batches) => batches;
  }

  return async function* (batches) {
    // A channel's every batch carries the same element: shaped once, not once a
    // channel-day.
    let element: XmltvChannel | undefined;
    let channel: XmltvChannel | undefined;

    for await (const batch of batches) {
      if (batch.channel !== element) {
        element = batch.channel;
        channel = shapeChannel(element, shaping);
      }

      yield {
        channel: channel!,
        programmes: batch.programmes.map((programme) => shapeProgramme(programme, shaping)),
        last: batch.last,
      };
    }
  };
}

/** One channel's programmes, gathered from its batches. */
export interface ChannelProgrammes {
  channel: XmltvChannel;
  programmes: XmltvProgramme[];
}

/**
 * A channel at a time: each channel's batches gathered into one, handed over
 * when its last has come — so a channel with nothing in any of them comes too.
 */
export function byChannel(): Stage<GuideBatch, ChannelProgrammes> {
  return async function* (batches) {
    let programmes: XmltvProgramme[] = [];

    for await (const batch of batches) {
      // One at a time: a call takes only so many arguments.
      for (const programme of batch.programmes) {
        programmes.push(programme);
      }

      if (batch.last) {
        yield { channel: batch.channel, programmes };
        programmes = [];
      }
    }
  };
}
