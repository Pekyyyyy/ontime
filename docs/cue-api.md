# Cue API for integrations

What an external app needs to edit and run timeline cues in step with Ontime.
Types are in `ontime-types` (`TimelineCue`, `CuePlayback`, `CueControl`).

Check `features` in `GET /data/session/info` before using any of this. The names are listed in
`apps/server/src/setup/supportedFeatures.ts` and never change meaning.

## Edit one cue

| Request                                           | Body                                                                 | Reply |
| ------------------------------------------------- | -------------------------------------------------------------------- | ----- |
| `POST /data/rundowns/:id/cues`                    | a cue: `track`, `start`, `end` and any other field, `id` is optional | 201   |
| `PATCH /data/rundowns/:id/cues/:cueId`            | the fields to change, `revision`                                     | 200   |
| `DELETE /data/rundowns/:id/cues/:cueId?revision=` |                                                                      | 200   |

All reply `{ revision, cue, changed, removed }`: the revision of the rundown, the saved cue (null once deleted), and
other cues which the edit moved or removed.

- `revision` on a cue changes with every edit of it. Send back the one you last saw. Compare it for equality only.
- A stale `revision` gets 409 with `{ message, current }`, where `current` is the cue as it is now. Without a
  `revision` the edit always applies.
- `PUT /data/rundowns/:id/entry` accepts the `revision` of an event and answers 409 in the same way.
- 404 is an unknown cue or rundown. 422 is an unknown lane, event or cue reference, or a loop of cues.
- `PUT /data/rundowns/:id/cues` still replaces every cue, without a check.

`data` is a free map of strings, numbers and booleans. A PATCH merges its keys, `null` removes one. Automations read
`{{cue.data.qlab}}`, `{{cue.timecode}}`, `{{cue.sender}}` and `{{timecode.value}}`.

`start.offset` of an `inside-event` trigger can be negative, for a cue before its event. A cue before the first event
does not fire on the clock, because the show is not running yet. `standby` is how many milliseconds ahead of its time
a cue shows "STAND BY", 0 for none.

An import with mode `override` replaces the cues when the incoming rundown has `cues`, and keeps the existing ones
when it does not.

## WebSocket answers

Add an `id` (string or number) to any action. The answer has the same `id`, with `payload` or `error`. Without an `id`
a failed action is only logged.

```json
{ "tag": "cue", "id": 7, "payload": { "go": "cam-41" } }
{ "tag": "cue", "id": 7, "error": "Cue cam-41 not found" }
```

## Run the cues from another clock

1. Connect over WebSocket and set a name: `{ "tag": "client-set", "payload": { "name": "Lens Lab" } }`.
2. Attach as the controller: `{ "tag": "cue", "payload": { "controller": "attach" } }`. Attach again after every
   reconnect. The last client to attach is the controller. `detach` leaves on purpose.
3. Hand over: `{ "tag": "cue", "payload": { "control": "external" } }`, or `/api/cue/control/external`. An operator can
   also do it in the editor. The mode is saved with the project and outlives a restart. Attaching never changes it, so
   a controller which comes back does not undo an operator who took control.

In external mode Ontime fires no cue by itself: none on the clock, none with the GO of an event, no chains and no "GO
next event". Event end actions and Roll are not cues and still run.

Orders from the controller, HTTP, OSC and other integrations play as usual. GO buttons in Ontime ask the controller
instead, which receives:

```json
{
  "tag": "cue-request",
  "payload": { "id": "a1b2", "cueId": "cam-41", "eventId": null, "from": "Showcaller", "at": 36903000 }
}
```

- With a `cueId`, answer with a `go` for it.
- With `cueId` null the request is for the GO of an event: `{ "tag": "start", "payload": { "id": "<eventId>" } }`, or
  `{ "tag": "start", "payload": "next" }` when `eventId` is null too.

The request clears with the next GO or event change. Panic, rearm, test and starting an event by hand stay direct.

A controller which disconnects, or does not answer WebSocket pings for about 4 seconds, shows as lost. The mode stays
external and Ontime waits. When an operator takes control, cues whose time already passed do not fire.

The store key `cueControl` holds `{ mode, controller, request }` for every client.

## Timecode

Send it with a GO:

- WebSocket: `{ "tag": "cue", "payload": { "go": "cam-41", "timecode": "10:15:03:12", "rate": 50, "frame": 2 } }`
- HTTP: `/api/cue/go/cam-41?timecode=10:15:03:12&rate=50&frame=2`
- OSC: `/ontime/cue/go/cam-41 "10:15:03:12"`

`rate` and `frame` (1 or 2, the two frames which share a timecode at 50p) are optional. The live state
`cuePlayback.cues[id]` has `timecode` and `sender`, missing for a cue which Ontime fired itself.

Send the running timecode as often as every frame: `{ "tag": "timecode", "payload": { "timecode": "10:15:03:12", "rate": 25 } }`,
and `"stop"` when it no longer runs. It is in the store key `timecode`.

## Report

`GET /data/report` has `cueReports`, by cue id: planned time, actual time, timecode and sender. It outlives Stop, and
clears with the report. A cue which runs again replaces its record. Tests are left out.
