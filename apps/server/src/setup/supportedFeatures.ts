/**
 * What this server supports beyond a stock Ontime of the same version
 * Integrations check for these names, so a name is never changed or reused
 */
export const supportedFeatures: string[] = [
  'cues',
  'cue-edit',
  'cue-revision',
  'entry-revision',
  'cue-control',
  'cue-timecode',
  'running-timecode',
  'cue-data',
  'cue-report',
  'cue-import-override',
  'cue-negative-offset',
  'cue-standby',
  'socket-request-id',
];
