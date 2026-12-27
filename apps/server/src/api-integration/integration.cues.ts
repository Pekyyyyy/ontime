import type { CueControlMode, Timecode, TimelineCueId } from 'ontime-types';

export type CueCommand =
  | { type: 'next' | 'panic' | 'rearm-all' }
  | { type: 'go'; cueId: TimelineCueId; timecode?: Timecode }
  | { type: 'rearm' | 'test'; cueId: TimelineCueId }
  | { type: 'control'; mode: CueControlMode }
  | { type: 'controller'; action: 'attach' | 'detach' };

const simpleCommands = ['next', 'panic', 'rearm-all'] as const;

const invalidCommand =
  'Cue command must be next, panic, rearm-all, one of go, rearm or test with a cue id, control or controller';

/**
 * Parses a cue integration payload
 * - /cue/{next | panic | rearm-all}
 * - /cue/{go | rearm | test}/{cue id}
 * - a GO can carry a timecode: { go: id, timecode, rate, frame }, /cue/go/{cue id}?timecode=&rate=&frame=
 *   or over OSC /cue/go/{cue id} with the timecode as its argument
 * - /cue/control/{ontime | external}, who runs the cues
 * - { controller: 'attach' | 'detach' }, the sender runs the cues in external control
 * @throws if the payload is not a valid command
 */
export function parseCueCommand(payload: unknown): CueCommand {
  const simple = simpleCommands.find((command) => command === payload);
  if (simple) return { type: simple };
  if (!isRecord(payload)) throw new Error(invalidCommand);

  if (typeof payload.go === 'string') {
    return makeGo(payload.go, payload);
  }
  if (isRecord(payload.go)) {
    const [cueId, extra] = Object.entries(payload.go)[0] ?? [];
    if (cueId) return makeGo(cueId, isRecord(extra) ? extra : { timecode: extra });
  }
  if (typeof payload.rearm === 'string') return { type: 'rearm', cueId: payload.rearm };
  if (typeof payload.test === 'string') return { type: 'test', cueId: payload.test };
  if (payload.control === 'ontime' || payload.control === 'external') {
    return { type: 'control', mode: payload.control };
  }
  if (payload.controller === 'attach' || payload.controller === 'detach') {
    return { type: 'controller', action: payload.controller };
  }
  throw new Error(invalidCommand);
}

function makeGo(cueId: TimelineCueId, extra: Record<string, unknown>): CueCommand {
  if (extra.timecode === undefined) return { type: 'go', cueId };
  return { type: 'go', cueId, timecode: parseTimecode(extra) };
}

/**
 * Parses a running timecode: { timecode, rate, frame }, only the timecode, or stop once it no longer runs
 * @throws if the timecode is not valid
 */
export function parseRunningTimecode(payload: unknown): Timecode | null {
  if (payload === 'stop') return null;
  return parseTimecode(isRecord(payload) ? payload : { timecode: payload });
}

function parseTimecode({ timecode, rate, frame }: Record<string, unknown>): Timecode {
  const parsedRate = rate === undefined || rate === null ? null : Number(rate);
  if (parsedRate !== null && !(parsedRate > 0 && parsedRate <= 120)) throw new Error('Invalid timecode rate');

  const parsedFrame = frame === undefined || frame === null ? null : Number(frame);
  if (parsedFrame !== null && parsedFrame !== 1 && parsedFrame !== 2) {
    throw new Error('Timecode frame must be 1 or 2');
  }

  // drop frame timecode has a semicolon before the frames
  const match = typeof timecode === 'string' ? /^(\d{2}):([0-5]\d):([0-5]\d)[:;](\d{2})$/.exec(timecode) : null;
  if (!match || Number(match[1]) > 23 || Number(match[4]) >= Math.ceil(parsedRate ?? 60)) {
    throw new Error('Timecode must be HH:MM:SS:FF, with less frames than the rate');
  }
  return { value: match[0], rate: parsedRate, frame: parsedFrame };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
