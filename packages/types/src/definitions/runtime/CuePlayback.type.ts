import type { EntryId } from '../core/OntimeEntry.js';
import type { TimelineCueId } from '../core/TimelineCue.type.js';

export type Timecode = {
  /** HH:MM:SS:FF, as it was sent */
  value: string;
  /** frames per second */
  rate: number | null;
  /** which of the two frames which share a timecode, at 50p and above */
  frame: 1 | 2 | null;
};

/**
 * - running: the cue had its GO and has not reached its end
 * - done: the cue played, it needs a rearm to play again
 * - test: the cue is being tested, it does not count as played
 * - stopped: a panic stopped the cue, it needs a rearm and the cues chained to it do not run
 */
export type CuePlaybackStatus = 'running' | 'done' | 'test' | 'stopped';

export type CuePlaybackEntry = {
  status: CuePlaybackStatus;
  /** when the cue had its GO, in milliseconds along the timeline (time of day plus the day of the show) */
  firedAt: number;
  /** when the cue ends, along the same axis */
  endsAt: number;
  /** who sent the GO, missing when Ontime fired the cue by itself */
  sender?: string;
  /** the timecode sent with the GO */
  timecode?: Timecode;
};

/**
 * The live state of the cues of the loaded rundown
 * A cue without an entry is armed
 */
export type CuePlayback = {
  rundownId: string | null;
  cues: Record<TimelineCueId, CuePlaybackEntry>;
};

/**
 * Who runs the cues
 * - ontime: cues fire on the clock, with the GO of their event and in chains
 * - external: nothing fires by itself, cues wait for a GO from the controller
 */
export type CueControlMode = 'ontime' | 'external';

/** A GO which an operator asked for in Ontime while a controller runs the cues */
export type CueGoRequest = {
  id: string;
  /** null asks for the GO of an event */
  cueId: TimelineCueId | null;
  /** the event to start when there is no cue, null leaves the choice to Ontime (start next) */
  eventId: EntryId | null;
  /** name of the client which asked */
  from: string;
  /** time of day */
  at: number;
};

export type CueControl = {
  mode: CueControlMode;
  /** the client which runs the cues in external mode, kept once it disconnects */
  controller: { name: string; connected: boolean } | null;
  /** the last request, until a GO answers it */
  request: CueGoRequest | null;
};
