import type { MaybeNumber } from '../../utils/utils.type.js';
import type { Timecode } from '../runtime/CuePlayback.type.js';
import type { EntryId } from './OntimeEntry.js';
import type { Rundown } from './Rundown.type.js';
import type { TimelineCueId } from './TimelineCue.type.js';

export type OntimeEventReport = {
  startedAt: MaybeNumber;
  startedAtDay: number | null;
  endedAt: MaybeNumber;
  endedAtDay: number | null;
  /**
   * Snapshot of the schedule taken when the event ran.
   * Keeping a copy is what makes a report a record: editing the rundown
   * afterwards no longer changes how a show that already happened is reported.
   */
  scheduledStart: number;
  scheduledDay: number;
  scheduledDuration: number;
};

export type OntimeReport = Record<EntryId, OntimeEventReport>;

/** The last GO of a timeline cue, a copy of its plan is kept as for events */
export type OntimeCueReport = {
  cueId: TimelineCueId;
  label: string;
  track: string;
  scheduledStart: MaybeNumber;
  scheduledDay: number | null;
  startedAt: number;
  startedAtDay: number;
  timecode: Timecode | null;
  /** who sent the GO, null when Ontime fired the cue by itself */
  sender: string | null;
};

/**
 * Show level times for the report.
 *
 * Planned times are snapshotted when the show starts, for the same reason the
 * per event schedule is. Actual times are derived from the events that ran.
 */
export type ShowReport = {
  plannedStart: MaybeNumber;
  plannedEnd: MaybeNumber;
  plannedDuration: MaybeNumber;
  actualStart: MaybeNumber;
  actualEnd: MaybeNumber;
  actualDuration: MaybeNumber;
};

/** Recorded event timings together with the rundown plan they are measured against. */
export type ReportData = {
  eventReports: OntimeReport;
  cueReports: Record<TimelineCueId, OntimeCueReport>;
  rundown: Rundown | null;
  show: ShowReport;
};
