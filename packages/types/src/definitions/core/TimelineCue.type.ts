import type { CustomFieldKey } from './CustomFields.type.js';
import type { EntryId } from './OntimeEntry.js';

export type TimelineCueId = string;

/**
 * What makes a timeline cue start
 * - event-go: the cue fires with the GO of an event
 * - inside-event: the cue fires with a GO at a planned offset inside an event, a negative offset is before the event
 * - auto-follow: the cue fires when another cue ends, after an optional wait
 * - auto-continue: the cue fires together with another cue, after an optional wait
 */
export type TimelineCueStart =
  | { trigger: 'event-go'; eventId: EntryId }
  | { trigger: 'inside-event'; eventId: EntryId; offset: number }
  | { trigger: 'auto-follow'; cueId: TimelineCueId; offset: number }
  | { trigger: 'auto-continue'; cueId: TimelineCueId; offset: number };

/**
 * What makes a timeline cue end
 * - duration: the cue runs for a fixed time after it starts
 * - event-go: the cue ends with the GO of an event, which may be several events later
 * - inside-event: the cue ends with a GO at a planned offset inside an event
 */
export type TimelineCueEnd =
  | { trigger: 'duration'; duration: number }
  | { trigger: 'event-go'; eventId: EntryId }
  | { trigger: 'inside-event'; eventId: EntryId; offset: number };

/**
 * How a cue starts once its time comes
 * - auto: the cue fires by itself
 * - manual: the cue waits for an operator GO, its time is a guide
 */
export type TimelineCueGoMode = 'auto' | 'manual';

/**
 * A cue can give the next event its GO
 * - auto-follow: once the cue ends, after the offset
 * - auto-continue: with the GO of the cue, after the offset
 */
export type TimelineCueNextEvent = {
  trigger: 'auto-follow' | 'auto-continue';
  offset: number;
  /**
   * the event which the cue starts, the cue is drawn and planned against its GO
   * - auto-follow: the cue ends the wait before the GO
   * - auto-continue: the cue starts the wait before the GO
   */
  eventId?: EntryId;
};

/** Values which integrations keep on a cue, eg: a camera number or a QLab cue number */
export type TimelineCueData = Record<string, string | number | boolean>;

export type TimelineCueStartTrigger = TimelineCueStart['trigger'];
export type TimelineCueEndTrigger = TimelineCueEnd['trigger'];

/**
 * A cue on a timeline lane, eg: a camera on PGM, a lighting state or a QLab cue
 * Each lane is a custom field of the project
 */
export type TimelineCue = {
  id: TimelineCueId;
  /** the custom field which this cue belongs to */
  track: CustomFieldKey;
  label: string;
  note: string;
  /** an empty string uses the colour of the custom field */
  colour: string;
  start: TimelineCueStart;
  /** a cue which ends with a duration of 0 is a one-shot: a single GO and nothing to stop */
  end: TimelineCueEnd;
  goMode: TimelineCueGoMode;
  /** whether the time of the cue moves with the running delay of the show, or stays at the planned time */
  followsDelay: boolean;
  /** when given, the cue moves the show to the next event */
  nextEvent?: TimelineCueNextEvent | null;
  /** how long before its time the cue shows as standing by, 0 for no standby */
  standby: number;
  data: TimelineCueData;
  /**
   * the revision of the rundown which last changed the cue
   * An edit which names an older one is refused, only compare it for equality
   */
  revision: number;
};

export type RundownCues = Record<TimelineCueId, TimelineCue>;

/** a cue as a client sends it, the server fills in what is missing */
export type TimelineCuePost = Partial<Omit<TimelineCue, 'revision'>> & Pick<TimelineCue, 'track' | 'start' | 'end'>;

/**
 * Changes to a cue, the fields which are left out stay as they are
 * Keys of data are merged, null removes a key
 */
export type TimelineCuePatch = Partial<Omit<TimelineCue, 'id' | 'revision' | 'data'>> & {
  data?: Record<string, TimelineCueData[string] | null>;
  /** the revision which the sender last saw, the edit is refused when the cue has changed since */
  revision?: number;
};

/** What an edit of a single cue did to the rundown */
export type TimelineCueChange = {
  /** the revision of the rundown, as in the refetch message which follows */
  revision: number;
  /** the cue as it was saved, null once deleted */
  cue: TimelineCue | null;
  /** other cues which moved with the edit, eg: the cues which followed a deleted one */
  changed: TimelineCue[];
  removed: TimelineCueId[];
};
