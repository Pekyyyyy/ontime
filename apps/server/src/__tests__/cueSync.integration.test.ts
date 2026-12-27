import {
  type ConflictResponse,
  type CustomFields,
  MessageTag,
  type ReportData,
  type Rundown,
  type RuntimeStore,
  type SessionStats,
  type TimelineCue,
  type TimelineCueChange,
} from 'ontime-types';

import { startTestServer, type TestServer } from './testServer.js';

type Packet = { tag: string; id?: string; payload?: any; error?: string };

/** A websocket client which keeps the runtime store as it is published */
async function connectClient(server: TestServer, type?: 'ontime') {
  const store: Partial<RuntimeStore> = {};
  const packets: Packet[] = [];
  const socket = new WebSocket(server.socketUrl);
  socket.addEventListener('message', (event) => {
    const packet: Packet = JSON.parse(String(event.data));
    if (packet.tag === MessageTag.RuntimeData) Object.assign(store, packet.payload);
    else packets.push(packet);
  });
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });
  onTestFinished(() => socket.close());
  if (type) socket.send(JSON.stringify({ tag: MessageTag.ClientSet, payload: { type, name: 'Showcaller' } }));

  let lastId = 0;
  return {
    store,
    packets,
    close: () => socket.close(),
    /** sends an action and waits for its answer */
    async request(tag: string, payload?: unknown): Promise<Packet> {
      const id = `request-${++lastId}`;
      socket.send(JSON.stringify({ tag, payload, id }));
      return vi.waitFor(() => {
        const answer = packets.find((packet) => packet.id === id);
        if (!answer) throw new Error('No answer yet');
        return answer;
      });
    },
  };
}

const customFields: CustomFields = { camera: { type: 'cue', label: 'camera', colour: '#f00' } };

function makeCue(id: string, patch: Partial<TimelineCue> = {}) {
  return {
    id,
    track: 'camera',
    label: id,
    start: { trigger: 'event-go', eventId: 'opening' },
    end: { trigger: 'duration', duration: 60_000 },
    goMode: 'manual',
    ...patch,
  };
}

/** The contract which an external cue controller, such as Lens Lab, relies on */
describe('cue sync', { timeout: 15_000 }, () => {
  let server: TestServer;
  let cuesPath: string;

  /** loads a rundown with one event which started a second ago */
  async function loadRundown(cues: ReturnType<typeof makeCue>[]) {
    const now = new Date();
    const timeOfDay = ((now.getHours() * 60 + now.getMinutes()) * 60 + now.getSeconds()) * 1000;
    const timeStart = Math.max(0, timeOfDay - 1000);
    const event = { id: 'opening', type: 'event', title: 'Opening', timeStart, duration: 600_000 };
    const response = await server.send('POST', '/data/rundowns/import', {
      mode: 'new',
      customFields,
      rundown: {
        id: 'show',
        title: 'Show',
        order: ['opening'],
        flatOrder: ['opening'],
        entries: { opening: { ...event, timeEnd: timeStart + 600_000 } },
        cues: Object.fromEntries(cues.map((cue) => [cue.id, cue])),
      },
    });
    const { loaded } = await response.json();
    cuesPath = `/data/rundowns/${loaded}/cues`;
  }

  const getRundown = async (): Promise<Rundown> => (await server.get('/data/rundowns/current')).json();

  beforeAll(async () => {
    server = await startTestServer();
  }, 15_000);

  afterAll(async () => {
    await server?.stop();
  });

  test('two clients add cues at the same time, and the second edit of a cue is refused', async () => {
    await loadRundown([]);
    const [first, second] = await Promise.all([
      server.send('POST', cuesPath, makeCue('one', { data: { camera: '41' } })),
      server.send('POST', cuesPath, makeCue('two')),
    ]);
    expect([first.status, second.status]).toEqual([201, 201]);
    expect(Object.keys((await getRundown()).cues ?? {}).toSorted()).toEqual(['one', 'two']);

    const { cue }: TimelineCueChange = await first.json();
    const edits = await Promise.all(
      ['CAM 1', 'CAM 2'].map((label) => server.send('PATCH', `${cuesPath}/one`, { label, revision: cue!.revision })),
    );
    expect(edits.map(({ status }) => status)).toEqual([200, 409]);
    const conflict: ConflictResponse<TimelineCue> = await edits[1].json();
    expect(conflict.current).toMatchObject({ id: 'one', label: 'CAM 1', data: { camera: '41' } });

    expect((await server.send('DELETE', `${cuesPath}/one?revision=${cue!.revision}`)).status).toBe(409);
    expect((await server.send('DELETE', `${cuesPath}/one?revision=${conflict.current.revision}`)).status).toBe(200);
    expect((await server.send('PATCH', `${cuesPath}/one`, { label: 'gone' })).status).toBe(404);
    expect((await server.send('PATCH', `${cuesPath}/two`, { track: 'unknown' })).status).toBe(422);
  });

  test('a controller runs the cues, and Ontime asks it for a GO', async () => {
    const onClock = makeCue('clock', {
      goMode: 'auto',
      start: { trigger: 'inside-event', eventId: 'opening', offset: 2000 },
    });
    await loadRundown([onClock, makeCue('manual')]);
    const operator = await connectClient(server, 'ontime');
    const controller = await connectClient(server);

    // without a controller to ask, the request fails
    expect(await controller.request('cue', { control: 'external' })).toMatchObject({ payload: 'success' });
    expect(await operator.request('cue', { go: 'manual' })).toMatchObject({
      error: expect.stringContaining('No cue controller connected'),
    });

    await controller.request('cue', { controller: 'attach' });
    await controller.request('start', { id: 'opening' });
    await vi.waitFor(() => expect(operator.store.eventNow?.id).toBe('opening'));

    // the GO of an event which is loaded, but not started
    await controller.request('stop');
    await controller.request('load', { id: 'opening' });
    await vi.waitFor(() => expect(operator.store.timer?.playback).toBe('armed'));
    expect(await operator.request('start')).toMatchObject({ payload: 'requested' });
    await vi.waitFor(() =>
      expect(operator.store.cueControl?.request).toMatchObject({ cueId: null, eventId: 'opening' }),
    );
    expect(operator.store.timer?.playback).toBe('armed');
    await controller.request('start', { id: 'opening' });
    await vi.waitFor(() => expect(operator.store.cueControl?.request).toBeNull());

    // the time of the cue passes, it stays armed
    await new Promise((resolve) => setTimeout(resolve, 2500));
    expect(operator.store.cuePlayback?.cues).toEqual({});

    expect(await operator.request('start', 'next')).toMatchObject({ payload: 'requested' });
    expect(operator.store.cuePlayback?.cues).toEqual({});
    await vi.waitFor(() => {
      const request = controller.packets.findLast(({ tag }) => tag === MessageTag.CueRequest)?.payload;
      expect(request).toMatchObject({ cueId: 'manual', from: 'Showcaller' });
    });
    expect(operator.packets.some(({ tag }) => tag === MessageTag.CueRequest)).toBe(false);

    await controller.request('cue', { go: 'clock', timecode: '10:15:03:12', rate: 50, frame: 2 });
    const timecode = { value: '10:15:03:12', rate: 50, frame: 2 };
    for (const client of [operator, controller]) {
      await vi.waitFor(() =>
        expect(client.store.cuePlayback?.cues.clock).toMatchObject({
          status: 'running',
          timecode,
          sender: expect.any(String),
        }),
      );
    }
    expect(operator.store.cueControl?.request).toBeNull();

    await controller.request('timecode', { timecode: '10:15:04:00', rate: 50 });
    await vi.waitFor(() => expect(operator.store.timecode?.value).toBe('10:15:04:00'));

    // the report outlives Stop
    await controller.request('stop');
    await vi.waitFor(() => expect(operator.store.cuePlayback?.cues).toEqual({}));
    const report: ReportData = await (await server.get('/data/report')).json();
    expect(report.cueReports).toMatchObject({
      clock: { startedAt: expect.any(Number), scheduledStart: expect.any(Number), timecode },
    });

    // losing the controller does not hand the cues back
    controller.close();
    await vi.waitFor(() => expect(operator.store.cueControl?.controller?.connected).toBe(false));
    expect(operator.store.cueControl?.mode).toBe('external');
    expect(operator.store.timecode).toBeNull();
    await operator.request('cue', { control: 'ontime' });
    expect(await operator.request('cue', { go: 'manual' })).toMatchObject({ payload: 'success' });
  });

  test('an override import brings its cues, and keeps the existing ones when it has none', async () => {
    await loadRundown([makeCue('one')]);
    const { cues: _cues, ...rundown } = await getRundown();
    const override = (incoming: object) =>
      server.send('POST', '/data/rundowns/import', {
        mode: 'override',
        targetRundownId: rundown.id,
        customFields,
        rundown: incoming,
      });

    await override(rundown);
    expect(Object.keys((await getRundown()).cues ?? {})).toEqual(['one']);
    await override({ ...rundown, cues: { two: makeCue('two') } });
    expect(Object.keys((await getRundown()).cues ?? {})).toEqual(['two']);
  });

  test('a failed action answers its sender', async () => {
    await loadRundown([]);
    const client = await connectClient(server);
    expect(await client.request('cue', { go: 'unknown' })).toEqual({
      tag: 'cue',
      id: 'request-1',
      error: 'Cue unknown not found',
    });
    expect(await client.request('version')).toMatchObject({ payload: expect.any(String) });
  });

  test('lists what it supports next to the version', async () => {
    const session: SessionStats = await (await server.get('/data/session')).json();
    expect(session.features).toContain('cue-edit');
  });

  test('cues keep their data, and who runs them, over a restart', async () => {
    await loadRundown([
      makeCue('early', {
        data: { camera: '41' },
        standby: 10_000,
        start: { trigger: 'inside-event', eventId: 'opening', offset: -5000 },
      }),
    ]);
    const client = await connectClient(server);
    await client.request('cue', { control: 'external' });
    const settings = await (await server.get('/data/settings')).json();
    // a settings form which was open since before does not take the cues back
    await server.send('POST', '/data/settings', { ...settings, cueControl: 'ontime', language: 'de' });
    client.close();

    await server.stop();
    server = await startTestServer();
    expect((await getRundown()).cues?.early).toMatchObject({
      data: { camera: '41' },
      standby: 10_000,
      start: { offset: -5000 },
    });
    const reconnected = await connectClient(server);
    await vi.waitFor(() => expect(reconnected.store.cueControl?.mode).toBe('external'));
  });
});
