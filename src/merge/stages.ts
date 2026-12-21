/**
 * Stages a guide's batches go through on their way to a reader — each an async
 * generator over {@link GuideBatch}es, composed by handing one to the next.
 *
 * Over batches rather than programmes because a stage costs an async step for
 * each thing it is handed: about 300 ns a programme, a few percent of writing
 * one, where over a channel-day's worth at a time it costs nothing measurable.
 * A stage per concern can then be a stage of its own, rather than one loop
 * doing everything to keep the cost down.
 */

import { shapeChannel, shapeProgramme, type Shaping } from '../xmltv/shape.js';
import type { XmltvChannel, XmltvProgramme } from '../xmltv/types.js';
import type { GuideBatch } from './guide.js';

/** The batches of these channels, by the ids the guide writes, and no others. */
export async function* channelsIn(
  batches: AsyncIterable<GuideBatch>,
  ids: ReadonlySet<string>,
): AsyncGenerator<GuideBatch> {
  for await (const batch of batches) {
    if (ids.has(batch.channel.id)) {
      yield batch;
    }
  }
}

/**
 * Each batch's programmes narrowed to those on in a stretch: starting before
 * `to`, and with a stop — a start, with none — after `from`. Either end left
 * out is no end.
 */
export async function* within(
  batches: AsyncIterable<GuideBatch>,
  from: Date | undefined,
  to: Date | undefined,
): AsyncGenerator<GuideBatch> {
  if (from === undefined && to === undefined) {
    yield* batches;

    return;
  }

  const after = from?.getTime() ?? Number.NEGATIVE_INFINITY;
  const before = to?.getTime() ?? Number.POSITIVE_INFINITY;

  for await (const batch of batches) {
    yield {
      ...batch,
      programmes: batch.programmes.filter((programme) => {
        const start = programme.start.getTime();

        return start < before && (programme.stop?.getTime() ?? start) > after;
      }),
    };
  }
}

/**
 * Each batch as a document shaped by `shaping` has it — channel and programmes
 * alike — or as it came, with nothing to shape.
 */
export async function* shaped(
  batches: AsyncIterable<GuideBatch>,
  shaping: Shaping | undefined,
): AsyncGenerator<GuideBatch> {
  if (shaping === undefined) {
    yield* batches;

    return;
  }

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
export async function* byChannel(
  batches: AsyncIterable<GuideBatch>,
): AsyncGenerator<ChannelProgrammes> {
  let programmes: XmltvProgramme[] = [];

  for await (const batch of batches) {
    programmes.push(...batch.programmes);

    if (batch.last) {
      yield { channel: batch.channel, programmes };
      programmes = [];
    }
  }
}
