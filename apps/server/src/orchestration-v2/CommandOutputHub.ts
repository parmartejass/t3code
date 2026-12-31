import {
  isOrchestrationV2WorkActive,
  OrchestrationV2CommandOutputError,
  type OrchestrationV2CommandOutputFrame,
  type OrchestrationV2SubscribeCommandOutputInput,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import {
  appendTerminalOutput,
  EMPTY_TERMINAL_OUTPUT,
  normalizeTerminalOutput,
  type TerminalOutputState,
  TERMINAL_OUTPUT_TAIL_CHARS,
  terminalOutputResumeText,
} from "@t3tools/shared/terminalOutput";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as EventSink from "./EventSink.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

/**
 * Live command output.
 *
 * Output never becomes an orchestration event. Adapters push raw chunks here
 * (through the session manager), the hub keeps a bounded, normalized tail per
 * running command, and `subscribe` serves one expanded row: the current tail,
 * then coalesced appends, then the persisted final output. Memory is bounded
 * per command and in count, and a client that is not showing the row receives nothing.
 */

/** Fastest a subscriber receives frames while output flows. */
const COMMAND_OUTPUT_FRAME_INTERVAL_MS = 100;
/** After a subscriber falls behind and is sent the whole tail, it waits this long. */
const COMMAND_OUTPUT_REPLACE_INTERVAL_MS = 500;
/** Raw text a subscriber may accumulate before it is sent the tail instead. */
const COMMAND_OUTPUT_MAX_APPEND_CHARS = 16 * 1024;
/** Raw text a command may hold before it is applied to its tail unread. */
const COMMAND_OUTPUT_MAX_UNAPPLIED_CHARS = TERMINAL_OUTPUT_TAIL_CHARS;
/** Running commands tracked at once; the least recently written is dropped beyond this. */
const MAX_LIVE_COMMANDS = 64;
/** Finished tails kept for a settle that reports no output of its own (an interrupt). */
const MAX_FINISHED_COMMANDS = 16;
/** Final output read from persistence is normalized from at most this many trailing chars. */
const MAX_FINAL_SOURCE_CHARS = TERMINAL_OUTPUT_TAIL_CHARS * 4;

interface Subscriber {
  pendingAppend: string;
  /** The next frame must carry the whole tail. */
  needsReplace: boolean;
  /** `needsReplace` was caused by the subscriber falling behind. */
  overflowed: boolean;
  readonly wake: Queue.Queue<void>;
}

export type CommandOutputTarget = OrchestrationV2SubscribeCommandOutputInput;

export interface CommandOutputHubShape {
  /** Add raw output for a running command. Called for every provider chunk. */
  readonly append: (input: CommandOutputTarget & { readonly chunk: string }) => Effect.Effect<void>;
  /**
   * The command settled. Its tail is kept briefly for a settle that carries no
   * output (an interrupt); otherwise the persisted output is what rows show.
   */
  readonly finish: (input: CommandOutputTarget) => Effect.Effect<void>;
  /** Frames for one row until its command settles; see `OrchestrationV2CommandOutputFrame`. */
  readonly subscribe: (
    input: CommandOutputTarget,
  ) => Stream.Stream<OrchestrationV2CommandOutputFrame, OrchestrationV2CommandOutputError>;
}

export class CommandOutputHub extends Context.Service<CommandOutputHub, CommandOutputHubShape>()(
  "t3/orchestration-v2/CommandOutputHub",
) {}

const isCommandOutputError = Schema.is(OrchestrationV2CommandOutputError);

function commandKey(target: CommandOutputTarget): string {
  return `${target.threadId}\u0000${target.itemId}`;
}

/** Claude Bash rows stored before #15505 hold the raw `{ stdout, stderr, interrupted, ... }` result. */
const decodeLegacyClaudeBashResult = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ stdout: Schema.String, stderr: Schema.String, interrupted: Schema.Boolean }),
  ),
);

function legacyClaudeBashOutput(output: string): string {
  if (!output.trimStart().startsWith('{"stdout"')) return output;
  const parsed = decodeLegacyClaudeBashResult(output);
  if (Option.isNone(parsed)) return output;
  const out = parsed.value.stdout.trim().length > 0 ? parsed.value.stdout : "";
  const err = parsed.value.stderr.trim().length > 0 ? parsed.value.stderr : "";
  return out.length > 0 && err.length > 0 && !out.endsWith("\n") ? `${out}\n${err}` : out + err;
}

/** The output a row shows from a persisted item, bounded before normalization. */
function persistedCommandOutput(output: string | undefined): {
  readonly text: string;
  readonly truncated: boolean;
} {
  if (output === undefined) return { text: "", truncated: false };
  let source = output;
  if (output.length > MAX_FINAL_SOURCE_CHARS) {
    // Start on a fresh line, so the cut can't land inside an escape sequence.
    source = output.slice(output.length - MAX_FINAL_SOURCE_CHARS);
    const newline = source.indexOf("\n");
    if (newline !== -1 && newline + 1 < source.length) source = source.slice(newline + 1);
  }
  const normalized = normalizeTerminalOutput(source);
  return {
    text: normalized.text,
    truncated: normalized.truncated || source.length !== output.length,
  };
}

/** Sets `key` as the newest entry of `map`, dropping the oldest beyond `max`. */
function setBounded<V>(
  map: Map<string, V>,
  key: string,
  value: V,
  max: number,
  onEvict?: (key: string) => void,
): void {
  map.delete(key);
  map.set(key, value);
  if (map.size <= max) return;
  const oldest = map.keys().next().value!;
  map.delete(oldest);
  onEvict?.(oldest);
}

/**
 * A running command's tail, and output not yet applied to it. Each apply costs
 * about as much as the whole bounded tail, and providers send a chunk per printed
 * line, so output waits until the tail is read or enough arrives. Where batching
 * changes the tail (lines longer than a quarter of it, redrawn by cursor moves),
 * the coalesced appends viewers apply already did.
 */
interface LiveTail {
  output: TerminalOutputState;
  unapplied: string;
}

function appliedTail(tail: LiveTail): TerminalOutputState {
  if (tail.unapplied.length > 0) {
    tail.output = appendTerminalOutput(tail.output, tail.unapplied);
    tail.unapplied = "";
  }
  return tail.output;
}

export const make = Effect.gen(function* () {
  const eventSink = yield* EventSink.EventSinkV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  // Insertion order doubles as recency: a write re-inserts its entry unless it is the newest.
  const tails = new Map<string, LiveTail>();
  let newestTailKey: string | undefined;
  const finished = new Map<string, TerminalOutputState>();
  const subscribers = new Map<string, Set<Subscriber>>();

  const wakeAll = (keySubscribers: ReadonlySet<Subscriber>, chunk: string) =>
    Effect.forEach(
      keySubscribers,
      (subscriber) => {
        if (!subscriber.needsReplace) {
          subscriber.pendingAppend += chunk;
          if (subscriber.pendingAppend.length > COMMAND_OUTPUT_MAX_APPEND_CHARS) {
            subscriber.needsReplace = true;
            subscriber.overflowed = true;
            subscriber.pendingAppend = "";
          }
        }
        return Queue.offer(subscriber.wake, undefined);
      },
      { discard: true },
    );

  const resyncEvicted = (oldest: string) => {
    // Its viewers no longer share the hub's state; resync them on the next frame.
    for (const subscriber of subscribers.get(oldest) ?? []) {
      subscriber.needsReplace = true;
      subscriber.pendingAppend = "";
    }
  };

  // Called for every provider chunk, usually with nobody watching the row.
  const append: CommandOutputHubShape["append"] = (input) =>
    Effect.suspend(() => {
      const { chunk } = input;
      if (chunk.length === 0) return Effect.void;
      const key = commandKey(input);
      let tail = tails.get(key);
      if (tail === undefined || key !== newestTailKey) {
        tail ??= { output: EMPTY_TERMINAL_OUTPUT, unapplied: "" };
        setBounded(tails, key, tail, MAX_LIVE_COMMANDS, resyncEvicted);
        newestTailKey = key;
      }
      tail.unapplied += chunk;
      if (tail.unapplied.length > COMMAND_OUTPUT_MAX_UNAPPLIED_CHARS) appliedTail(tail);
      const keySubscribers = subscribers.get(key);
      return keySubscribers === undefined ? Effect.void : wakeAll(keySubscribers, chunk);
    });

  const finish: CommandOutputHubShape["finish"] = (target) =>
    Effect.sync(() => {
      const key = commandKey(target);
      const tail = tails.get(key);
      if (tail === undefined) return;
      tails.delete(key);
      setBounded(finished, key, appliedTail(tail), MAX_FINISHED_COMMANDS);
    });

  const subscribe: CommandOutputHubShape["subscribe"] = (target) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const key = commandKey(target);
        const wake = yield* Queue.sliding<void>(1);
        const subscriber: Subscriber = {
          pendingAppend: "",
          needsReplace: true,
          overflowed: false,
          wake,
        };
        // Attach before reading anything, so no chunk falls between a read and the attach.
        const keySubscribers = subscribers.get(key) ?? new Set<Subscriber>();
        keySubscribers.add(subscriber);
        subscribers.set(key, keySubscribers);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            keySubscribers.delete(subscriber);
            if (keySubscribers.size === 0 && subscribers.get(key) === keySubscribers) {
              subscribers.delete(key);
            }
          }),
        );

        // The persisted item says when the command is done and what it finally printed.
        // Providers that report output only in item snapshots (ACP, Pi) stream through here too.
        let snapshotOutput: string | undefined;
        let lost: Cause.Cause<unknown> | undefined;
        let settled: Extract<OrchestrationV2TurnItem, { type: "command_execution" }> | undefined;
        const observe = (item: OrchestrationV2TurnItem | undefined) =>
          Effect.suspend(() => {
            if (item === undefined || item.type !== "command_execution") return Effect.void;
            if (!isOrchestrationV2WorkActive(item.status)) {
              settled = item;
            } else if (item.output !== undefined && item.output !== snapshotOutput) {
              snapshotOutput = item.output;
            } else {
              return Effect.void;
            }
            subscriber.needsReplace = true;
            return Queue.offer(wake, undefined);
          });
        const fromSequence = yield* eventSink.latestSequence({ threadId: target.threadId });
        yield* eventSink
          .stream({
            threadId: target.threadId,
            afterSequence: fromSequence,
            eventType: "turn-item.updated",
          })
          .pipe(
            Stream.runForEach((stored) =>
              stored.event.type === "turn-item.updated" && stored.event.payload.id === target.itemId
                ? observe(stored.event.payload)
                : Effect.void,
            ),
            // Without its event stream the row can never settle: end with an error
            // instead of waiting forever.
            Effect.catchCause((cause) =>
              Effect.sync(() => {
                lost = cause;
              }).pipe(Effect.andThen(Queue.offer(wake, undefined))),
            ),
            Effect.forkScoped,
          );
        const item = yield* projections.getTurnItem(target);
        // Only command rows have output; anything else would hold a subscription open forever.
        if (item === null || item.type !== "command_execution") {
          return yield* new OrchestrationV2CommandOutputError({
            threadId: target.threadId,
            message: "No such command.",
          });
        }
        yield* observe(item);
        yield* Queue.offer(wake, undefined);

        let lastFrameAt: number | undefined;
        let throttle = COMMAND_OUTPUT_FRAME_INTERVAL_MS;
        const nextFrame = Effect.gen(function* (): Effect.fn.Return<
          OrchestrationV2CommandOutputFrame,
          OrchestrationV2CommandOutputError
        > {
          yield* Queue.take(wake);
          if (lost !== undefined) {
            return yield* new OrchestrationV2CommandOutputError({
              threadId: target.threadId,
              message: "Lost the thread's event stream.",
              cause: Cause.squash(lost),
            });
          }
          const now = yield* Clock.currentTimeMillis;
          if (lastFrameAt !== undefined && now - lastFrameAt < throttle) {
            yield* Effect.sleep(throttle - (now - lastFrameAt));
          }
          lastFrameAt = yield* Clock.currentTimeMillis;
          throttle = COMMAND_OUTPUT_FRAME_INTERVAL_MS;
          // A finished tail still shows until the settled item arrives.
          const live = tails.get(key);
          const tail = live === undefined ? finished.get(key) : appliedTail(live);
          if (settled !== undefined) {
            if (settled.output === undefined && tail !== undefined) {
              return {
                kind: "replace",
                text: tail.text,
                truncated: tail.truncated,
                running: false,
              };
            }
            const output = settled.output && legacyClaudeBashOutput(settled.output);
            return { kind: "replace", ...persistedCommandOutput(output), running: false };
          }
          if (subscriber.needsReplace || tail === undefined) {
            if (subscriber.overflowed) throttle = COMMAND_OUTPUT_REPLACE_INTERVAL_MS;
            subscriber.needsReplace = false;
            subscriber.overflowed = false;
            subscriber.pendingAppend = "";
            if (tail === undefined) {
              return { kind: "replace", ...persistedCommandOutput(snapshotOutput), running: true };
            }
            // The cursor, style and any unfinished escape ride along so the client
            // applies later appends exactly as the hub does.
            return {
              kind: "replace",
              text: terminalOutputResumeText(tail),
              truncated: tail.truncated,
              running: true,
            };
          }
          const text = subscriber.pendingAppend;
          subscriber.pendingAppend = "";
          return { kind: "append", text, truncated: tail.truncated, running: true };
        });
        return Stream.fromEffectRepeat(nextFrame).pipe(
          Stream.filter((frame) => frame.kind !== "append" || frame.text.length > 0),
          Stream.takeUntil((frame) => !frame.running),
        );
      }).pipe(
        Effect.mapError((cause) =>
          isCommandOutputError(cause)
            ? cause
            : new OrchestrationV2CommandOutputError({
                threadId: target.threadId,
                message: "Failed to read command output.",
                cause,
              }),
        ),
      ),
    );

  return CommandOutputHub.of({ append, finish, subscribe });
});

export const layer: Layer.Layer<
  CommandOutputHub,
  never,
  EventSink.EventSinkV2 | ProjectionStore.ProjectionStoreV2
> = Layer.effect(CommandOutputHub, make);
