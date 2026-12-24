// v0.1 demo: Open Dynamic Export's MQTT output -> bridge -> two OCPP chargers.
//
// No real ODE here: an in-process MQTT broker (aedes) and a fake ODE that
// publishes ODE-shaped messages every second, as real ODE does. Timeline
// (seconds from the first message):
//    0  default 5 kW                          -> 2500 W each
//       (learnt as the default once it has held for 5 s)
//   14  control EVENING-PEAK 3 kW until 40    -> 1500 W each
//   16  bad messages mixed in (must be ignored)
//   20  only bad messages from now on (must not count as "alive")
//   24  broker goes down
//  ~25  comms lost (5 s without a valid message) -> fail-safe default, 2500 W each
//   28  broker back up; 29 valid messages again  -> 1500 W each (control still on)
//   40  control ends                          -> 2500 W each
// Newer ODE from here (sends "connected" and "defaultLimits"; its default is
// now 4 kW, so using it, not the learnt 5 kW, shows in the shares):
//   44  control LATE-PEAK 3 kW until 58       -> 1500 W each
//   46  ODE loses the network (connected: false), keeps sending its schedule
//  ~49  lost for networkLostAfterMs (3 s)     -> fail-safe, ODE's default 4 kW: 2000 W each
//   52  ODE reaches the network again         -> 1500 W each
//   58  control ends                          -> 2000 W each (ODE's default)
// Then, without a broker: a value seen while ODE ramps isn't learnt as the
// default, and checks of the newer fields.
// Exits non-zero on failure.
import net from 'node:net';
import { Aedes } from 'aedes';
import { Bridge } from './bridge.js';
import { SimCharger } from './chargerSim.js';
import { Manager, SETTLE_MS } from './csms.js';
import { OdeMqttSource } from './odeMqttSource.js';

// Tab A's ports (8090-8099 / 9010-9019), so this runs alongside the other demos.
const MQTT_PORT = 8090;
const OCPP_PORT = 9010;
const EV_MAX_W = 7400;
const CHARGER_IDS = ['CP1', 'CP2'];
const TOPIC = 'limits'; // ODE's publish.mqtt.topic; the csipAus data goes to limits/csipAus

const CONTROL = { mRID: 'EVENING-PEAK', fromSec: 14, toSec: 40, importLimitW: 3000 };
const DEFAULT_IMPORT_W = 5000;
// Newer ODE phase.
const NEW_ODE_FROM_SEC = 44;
const CONTROL_2 = { mRID: 'LATE-PEAK', fromSec: 44, toSec: 58, importLimitW: 3000 };
const NEW_DEFAULT_IMPORT_W = 4000;
const NETWORK_LOST_FROM_SEC = 46;
const NETWORK_BACK_AT_SEC = 52;
const NETWORK_LOST_AFTER_MS = 3000;
const BAD_MIXED_IN_FROM_SEC = 16;
const VALID_STOPS_AT_SEC = 20;
const BROKER_DOWN_AT_SEC = 24;
const BROKER_UP_AT_SEC = 28;
const VALID_RESUMES_AT_SEC = 29;
const END_AT_SEC = 62;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// An MQTT broker on MQTT_PORT that can be stopped and started again.
class Broker {
    private aedes?: Aedes;
    private server?: net.Server;

    async start(): Promise<void> {
        this.aedes = await Aedes.createBroker();
        this.server = net.createServer(this.aedes.handle);
        await new Promise<void>((resolve) => this.server!.listen(MQTT_PORT, resolve));
    }

    async stop(): Promise<void> {
        const { aedes, server } = this;
        this.aedes = this.server = undefined;
        // Closing aedes disconnects its clients, which lets the server close.
        await new Promise<void>((resolve) => aedes?.close(() => resolve()) ?? resolve());
        await new Promise<void>((resolve) => server?.close(() => resolve()) ?? resolve());
    }

    publish(topic: string, payload: string): void {
        this.aedes?.publish({ cmd: 'publish', topic, payload: Buffer.from(payload), qos: 0, retain: false, dup: false }, () => {});
    }
}

// What real ODE would publish at `atMs` (see odeMqttSource.ts and
// plans/notes/tab-a.md for the format).
function odeMessages(atMs: number, t0: number): { main: string; csipAus: string } {
    const sec = (atMs - t0) / 1000;
    const newer = sec >= NEW_ODE_FROM_SEC;
    const control = newer ? CONTROL_2 : CONTROL;
    const defaultW = newer ? NEW_DEFAULT_IMPORT_W : DEFAULT_IMPORT_W;
    const start = t0 + control.fromSec * 1000;
    const end = t0 + control.toSec * 1000;
    const active = start <= atMs && atMs < end;
    const importW = active ? control.importLimitW : defaultW;
    const iso = (ms: number) => new Date(ms).toISOString();
    // ODE lists active and upcoming controls; finished ones drop off.
    const importSchedules = atMs < end
        ? [{
            startInclusive: iso(start),
            endExclusive: iso(end),
            effectiveStartInclusive: iso(start),
            effectiveEndExclusive: iso(end),
            mRID: control.mRID,
            derControlBase: { opModImpLimW: { value: control.importLimitW / 1000, multiplier: 3 } },
            responseRequired: '03',
            replyToHref: '/rsps',
        }]
        : [];
    return {
        // ODE's main topic; the source ignores it (see odeMqttSource.ts).
        main: JSON.stringify({
            opModEnergize: { value: true, source: 'csipAus' },
            opModConnect: { value: true, source: 'csipAus' },
            opModImpLimW: { value: importW, source: 'csipAus' },
        }),
        csipAus: JSON.stringify({
            // Newer ODE only (ODE PR #148).
            ...(newer && {
                connected: !(sec >= NETWORK_LOST_FROM_SEC && sec < NETWORK_BACK_AT_SEC),
                defaultLimits: { source: 'defaultDerControl', opModExpLimW: 1500, opModImpLimW: defaultW },
            }),
            limit: { source: 'csipAus', opModEnergize: true, opModConnect: true, opModExpLimW: 5000, opModImpLimW: importW },
            setGradW: 27,
            schedules: {
                opModExpLimW: [], opModGenLimW: [], opModImpLimW: importSchedules,
                opModLoadLimW: [], opModEnergize: [], opModConnect: [],
            },
        }),
    };
}

// Each would change the limit if it got through: to 0, 200 or 100 W each.
const BAD_MESSAGES = [
    'not json {',
    JSON.stringify({ limit: { opModImpLimW: -100 }, schedules: { opModImpLimW: [] } }),
    JSON.stringify({ limit: { opModImpLimW: '400' }, schedules: { opModImpLimW: [] } }),
    JSON.stringify({ limit: { opModImpLimW: 400 } }), // no schedules
    JSON.stringify({ limit: { opModImpLimW: 200 }, schedules: { opModImpLimW: [{ mRID: 'X', effectiveStartInclusive: 'soon' }] } }),
    JSON.stringify([1, 2, 3]),
];

async function main() {
    const broker = new Broker();
    await broker.start();

    const manager = new Manager();
    await manager.listen(OCPP_PORT);
    const sims = CHARGER_IDS.map(
        (id) => new SimCharger({ id, endpoint: `ws://localhost:${OCPP_PORT}`, evMaxW: EV_MAX_W }),
    );
    const chargersReady = Promise.all(CHARGER_IDS.map((id) => manager.waitForCharger(id)));
    await Promise.all(sims.map((s) => s.start()));
    const chargers = await chargersReady;

    const source = new OdeMqttSource({
        url: `mqtt://localhost:${MQTT_PORT}`,
        topic: TOPIC,
        commsLostAfterMs: 5000,
        networkLostAfterMs: NETWORK_LOST_AFTER_MS,
    });
    source.start();

    // The fake ODE: one message a second, following the timeline.
    const t0 = Date.now();
    let fakeOdeRunning = true;
    let badIndex = 0;
    const fakeOde = (async () => {
        let brokerUp = true;
        for (let n = 0; fakeOdeRunning; n++) {
            const now = Date.now();
            const sec = (now - t0) / 1000;
            if (brokerUp && sec >= BROKER_DOWN_AT_SEC && sec < BROKER_UP_AT_SEC) {
                console.log('[DEMO] broker going down');
                await broker.stop();
                brokerUp = false;
            } else if (!brokerUp && sec >= BROKER_UP_AT_SEC) {
                console.log('[DEMO] broker back up');
                await broker.start();
                brokerUp = true;
            }
            const valid = sec < VALID_STOPS_AT_SEC || sec >= VALID_RESUMES_AT_SEC;
            if (valid) {
                const m = odeMessages(now, t0);
                broker.publish(TOPIC, m.main);
                broker.publish(source.csipAusTopic, m.csipAus);
            }
            if (sec >= BAD_MIXED_IN_FROM_SEC && sec < VALID_RESUMES_AT_SEC) {
                broker.publish(source.csipAusTopic, BAD_MESSAGES[badIndex++ % BAD_MESSAGES.length]);
            }
            await sleep(t0 + (n + 1) * 1000 - Date.now()); // on the second, without drift
        }
    })();

    const bridge = new Bridge(source, chargers, { pollMs: 1000, tickMs: 500 });
    await bridge.start();
    await sleep(t0 + END_AT_SEC * 1000 - Date.now());

    await bridge.stop();
    fakeOdeRunning = false;
    await fakeOde;
    await source.stop();
    await Promise.all(sims.map((s) => s.stop()));
    await manager.close();
    await broker.stop();

    // Like runBridge.ts's check: after each change was acked, and until the
    // next change to that charger was sent, every reading must equal what the
    // car can draw under its share. Readings between send and ack are
    // ambiguous (one may be in flight) and skipped.
    console.log();
    const problems: string[] = [];
    const wantShares = '2500,1500,2500,1500,2500,1500,2000,1500,2000';
    const wantCommsLost = 'false,false,true,false,false,false,true,false,false';
    for (const charger of chargers) {
        const r = charger.readings;
        const changes = bridge.changes.filter((c) => c.chargerId === charger.id);
        console.log(`${charger.id} power each second (W): [${r.map((x) => x.watts).join(', ')}]`);
        console.log(`${charger.id} shares applied (W):    [${changes.map((c) => `${c.limitW} of ${c.siteLimitW} ${c.commsLost ? 'FAIL-SAFE ' : ''}${c.source}`).join(', ')}]`);

        const shares = changes.map((c) => c.limitW).join();
        if (shares !== wantShares) problems.push(`${charger.id}: expected shares ${wantShares}, got ${shares}`);
        const lost = changes.map((c) => c.commsLost).join();
        if (lost !== wantCommsLost) problems.push(`${charger.id}: expected comms lost ${wantCommsLost}, got ${lost}`);
        changes.forEach((c, i) => {
            const until = changes[i + 1]?.sentAt ?? Infinity;
            const want = Math.min(EV_MAX_W, c.limitW ?? EV_MAX_W);
            // Strictly after the ack: a reading stamped in the same millisecond
            // may have arrived just before the reply.
            const under = r.filter((x) => x.at >= c.ackedAt + SETTLE_MS && x.at < until);
            const got = under.map((x) => x.watts);
            const sec = (ms: number) => ((ms - t0) / 1000).toFixed(2);
            if (got.length === 0) problems.push(`${charger.id}: no readings under share ${c.limitW}`);
            if (got.some((w) => w !== want)) {
                problems.push(`${charger.id}: under share ${c.limitW} (sent ${sec(c.sentAt)} s, acked ${sec(c.ackedAt)} s) wanted ${want}, got [${under.map((x) => `${x.watts}@${sec(x.at)}`)}]`);
            }
        });

        // The fail-safe must have kicked in after the last valid message, not before.
        const failSafe = changes.find((c) => c.commsLost);
        const lastValidBefore = t0 + (VALID_STOPS_AT_SEC - 1) * 1000;
        if (failSafe && failSafe.sentAt < lastValidBefore + source.commsLostAfterMs) {
            problems.push(`${charger.id}: fail-safe after ${(failSafe.sentAt - lastValidBefore) / 1000} s, before the ${source.commsLostAfterMs / 1000} s timeout`);
        }
        // ...and the network-lost one not before networkLostAfterMs.
        const netFailSafe = changes.filter((c) => c.commsLost)[1];
        const netLostAt = t0 + NETWORK_LOST_FROM_SEC * 1000;
        if (netFailSafe && netFailSafe.sentAt < netLostAt + NETWORK_LOST_AFTER_MS - 1000) {
            problems.push(`${charger.id}: network-lost fail-safe after ${(netFailSafe.sentAt - netLostAt) / 1000} s, before the ${NETWORK_LOST_AFTER_MS / 1000} s timeout`);
        }
    }
    console.log(`bad messages ignored: ${source.rejectedMessages}`);
    if (source.rejectedMessages === 0) problems.push('no bad messages were rejected (were any sent?)');

    // Ramps (seen with real ODE): after the default has held, ODE ramps
    // down 13.5 W a second (setGradW 27 x a 5 kW inverter). None of those
    // values may become the default, or a comms loss mid-ramp would fall
    // back to a number the network never sent.
    const ramp = new OdeMqttSource({ url: 'mqtt://unused', topic: TOPIC, log: () => {} });
    const message = (w: number) => JSON.stringify({ limit: { source: 'csipAus', opModImpLimW: w }, schedules: { opModImpLimW: [] } });
    for (let s = 0; s <= 6; s++) ramp.onMessage(message(DEFAULT_IMPORT_W), t0 + s * 1000);
    for (let s = 1; s <= 60; s++) ramp.onMessage(message(DEFAULT_IMPORT_W - 13.5 * s), t0 + (6 + s) * 1000);
    const learnt = ramp.defaultImportLimit().importLimitW;
    console.log(`default after a 60 s ramp: ${learnt} W`);
    if (learnt !== DEFAULT_IMPORT_W) problems.push(`a value seen mid-ramp was learnt as the default: ${learnt} W`);

    // Newer ODE fields, without a broker.
    const T = t0;
    const newer = (extra: object, controls: object[] = []) =>
        JSON.stringify({ limit: { source: 'csipAus', opModImpLimW: 3000 }, schedules: { opModImpLimW: controls }, ...extra });
    const midControl = [{ mRID: 'C', effectiveStartInclusive: new Date(T - 60_000).toISOString(), effectiveEndExclusive: new Date(T + 60_000).toISOString() }];
    const fresh = (opts: object = {}) => new OdeMqttSource({ url: 'mqtt://unused', topic: TOPIC, log: () => {}, ...opts });

    const started = fresh({ fallbackImportLimitW: 1500 });
    started.onMessage(newer({ connected: true, defaultLimits: { source: 'defaultDerControl', opModImpLimW: 5000 } }, midControl), T);
    const d1 = started.defaultImportLimit().importLimitW;
    if (d1 !== 5000) problems.push(`started mid-control: default should be ODE's 5000 W at once, got ${d1}`);

    const noDefault = fresh({ fallbackImportLimitW: 1500 });
    noDefault.onMessage(newer({ connected: true, defaultLimits: null }), T);
    const d2 = noDefault.defaultImportLimit().importLimitW;
    if (d2 !== 1500) problems.push(`defaultLimits null: should use fallbackImportLimitW 1500, got ${d2}`);

    const noImport = fresh({ fallbackImportLimitW: 1500 });
    noImport.onMessage(newer({ connected: true, defaultLimits: { source: 'defaultDerControl', opModExpLimW: 1500 } }), T);
    const d3 = noImport.defaultImportLimit();
    if (d3.importLimitW !== undefined) problems.push(`default with no import limit: should be none, got ${d3.importLimitW}`);

    const off = fresh();
    off.onMessage(newer({ connected: false }), T);
    if (off.upstreamLost(T + 3_600_000) !== undefined) problems.push('networkLostAfterMs unset: ODE losing the network must only be logged');

    const net = fresh({ networkLostAfterMs: 30_000 });
    net.onMessage(newer({ connected: false }), T);
    net.onMessage(newer({ connected: false }), T + 20_000);
    if (net.upstreamLost(T + 29_000) !== undefined) problems.push('network lost 29 s of 30: fail-safe too early');
    if (net.upstreamLost(T + 31_000) === undefined) problems.push('network lost 31 s of 30: no fail-safe');
    net.onMessage(newer({ connected: true }), T + 32_000);
    if (net.upstreamLost(T + 33_000) !== undefined) problems.push('network back: fail-safe still on');

    const strict = fresh();
    for (const bad of [newer({ connected: 'yes' }), newer({ defaultLimits: 5000 }), newer({ defaultLimits: { opModImpLimW: -1 } })]) strict.onMessage(bad, T);
    if (strict.rejectedMessages !== 3) problems.push(`bad connected/defaultLimits: ${strict.rejectedMessages} of 3 rejected`);
    console.log('newer ODE fields checked (defaultLimits, connected)');

    console.log(problems.length === 0
        ? 'RESULT: PASS - followed ODE, ignored bad messages, fell back to the default when ODE went silent or lost the network, and recovered'
        : `RESULT: FAIL\n  ${problems.join('\n  ')}`);
    process.exit(problems.length === 0 ? 0 : 1);
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
