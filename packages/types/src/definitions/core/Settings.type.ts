import type { CueControlMode } from '../runtime/CuePlayback.type.js';
import type { TimeFormat } from './TimeFormat.type.js';

export type Settings = {
  version: string;
  editorKey: null | string;
  operatorKey: null | string;
  timeFormat: TimeFormat;
  language: string;
  /**
   * Custom names for the aux timers, in order (index 0 is aux timer 1).
   * An empty string means the timer is unnamed and consumers show the default label
   */
  auxTimerNames: [string, string, string];
  /** who runs the timeline cues, changed with the cue action and never with the other settings */
  cueControl: CueControlMode;
};
