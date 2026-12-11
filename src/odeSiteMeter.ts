// Site meter: what Open Dynamic Export's meter reads. Two ways in:
//  - OdeSiteMeter: ODE's REST API. Works with any ODE.
//  - OdeMqttSiteMeter: ODE's `<topic>/meters` MQTT topic. Newer ODE only
//    (main since Dec 2026, PR #148, asked for in issue #146).
//
// ODE already reads the site's meter to control solar export, and the
// installer has set that meter up in ODE's config. GET
// /api/coordinator/status returns its latest sample:
//
//   { "running": true,
//     "siteSample": { "date": "2026-11-02T01:00:00.000Z",
//                     "realPower": { "type": "noPhase", "net": 1200 }, ... }, ... }
//
// `realPower.net` is in W: positive = site importing, negative = exporting,
// the same way round as Bridge's house load. Source references and the
// reasons for choosing this over reading Modbus: plans/notes/site-meter.md.
//
// A meter that dies doesn't look dead: ODE keeps returning its last good
// sample. So a sample only counts if its `date` has changed since the last
// one. Comparing dates with each other, not with our clock, means ODE on
// another box with a different clock is fine.
//
// Exception: ODE's "mqtt" meter type stamps a new date on the last message it
// got every time it's read, so if THAT meter dies we can't tell. ODE's
// sunspec, sma and powerwall2 meters stamp the date when they read the meter.
// Newer ODE keeps the time it received the reading on the meters topic, so
// OdeMqttSiteMeter doesn't have this blind spot.
import mqtt from 'mqtt';
import { addReading, type Metered, type PowerReading } from './csms.js';

export const ODE_STATUS_PATH = '/api/coordinator/status';

// A sample is already this old, at most, when we fetch it (ODE reads its meter
// every 200 ms by default). Bridge only trusts site readings taken after the
// chargers settled, so a reading is stamped as if taken this long before we
// asked: claiming to be newer than it is would let a pre-change sample through.
const SAMPLE_MAX_AGE_MS = 1000;
const MIN_REQUEST_TIMEOUT_MS = 2000;

export interface OdeSiteMeterOptions {
    url: string; // ODE's address, e.g. http://open-dynamic-export:3000
    pollMs?: number;
    log?: (msg: string) => void;
}

export class OdeSiteMeter implements Metered {
    readonly id = 'site';
    readonly readings: PowerReading[] = [];
    private statusUrl: string;
    private pollMs: number;
    private log: (msg: string) => void;
    private running = false;
    private loop?: Promise<void>;
    private lastDateMs?: number;
    private lastProblem?: string; // only used to log the moment it changes
    private abort?: AbortController;

    constructor(opts: OdeSiteMeterOptions) {
        this.statusUrl = new URL(ODE_STATUS_PATH, opts.url).href;
        this.pollMs = opts.pollMs ?? 1000;
        this.log = opts.log ?? ((m) => console.log(`[ODE-METER] ${m}`));
    }

    /** Start polling. Returns at once and never throws: ODE may not be up yet. */
    start(): void {
        if (this.running) return;
        this.running = true;
        this.loop = this.pollLoop();
    }

    async stop(): Promise<void> {
        this.running = false;
        this.abort?.abort();
        await this.loop;
    }

    // A loop with await, not setInterval, so a slow ODE can't pile up requests.
    private async pollLoop(): Promise<void> {
        while (this.running) {
            const startedAt = Date.now();
            await this.pollOnce(startedAt);
            const wait = this.pollMs - (Date.now() - startedAt);
            if (this.running && wait > 0) await new Promise((r) => setTimeout(r, wait));
        }
    }

    private async pollOnce(askedAt: number): Promise<void> {
        let sample: OdeSiteSample;
        try {
            this.abort = new AbortController();
            const timer = setTimeout(() => this.abort?.abort(), Math.max(this.pollMs, MIN_REQUEST_TIMEOUT_MS));
            try {
                const res = await fetch(this.statusUrl, { signal: this.abort.signal });
                if (!res.ok) throw new Error(`HTTP ${res.status}`);
                sample = parseOdeStatus(await res.text());
            } finally {
                clearTimeout(timer);
            }
        } catch (err) {
            if (!this.running) return; // stop() cut it short
            this.report(`couldn't read the site meter from ${this.statusUrl}: ${describe(err)}`);
            return;
        }

        if (this.lastProblem) this.log('reading the site meter from ODE again');
        this.lastProblem = undefined;

        // The first sample only sets the baseline: it could be from a meter
        // that died long ago. Same date as last time: nothing new was read.
        const isNew = this.lastDateMs !== undefined && sample.dateMs !== this.lastDateMs;
        this.lastDateMs = sample.dateMs;
        if (isNew) addReading(this.readings, { at: askedAt - SAMPLE_MAX_AGE_MS, watts: sample.watts });
    }

    // Polled every second: say each problem once, not every time.
    private report(problem: string): void {
        if (problem !== this.lastProblem) this.log(problem);
        this.lastProblem = problem;
    }
}

export interface OdeMqttSiteMeterOptions {
    url: string; // the broker (same as limitSource.url)
    metersTopic: string; // ODE's publish.mqtt.meters; ODE's default is `<topic>/meters`
    username?: string;
    password?: string;
    log?: (msg: string) => void;
}

/**
 * The site meter from ODE's meters topic. ODE publishes a snapshot whenever
 * its site meter OR its inverters give a new reading, so the same site sample
 * can arrive many times: as with REST, it only counts when its `date` changes.
 * Nothing arriving at all (ODE or broker down) needs no code here: no new
 * readings, so Bridge's silentAfterMs gives the chargers 0 W.
 */
export class OdeMqttSiteMeter implements Metered {
    readonly id = 'site';
    readonly readings: PowerReading[] = [];
    private client?: mqtt.MqttClient;
    private log: (msg: string) => void;
    private lastDateMs?: number;
    private lastProblem?: string; // only used to log the moment it changes

    constructor(private readonly opts: OdeMqttSiteMeterOptions) {
        this.log = opts.log ?? ((m) => console.log(`[ODE-METER] ${m}`));
    }

    /** Connect and subscribe. Returns at once; mqtt.js keeps reconnecting by itself. */
    start(): void {
        if (this.client) return;
        this.client = mqtt.connect(this.opts.url, {
            username: this.opts.username,
            password: this.opts.password,
            reconnectPeriod: 1000,
            connectTimeout: 5000,
            resubscribe: false, // we subscribe on every 'connect' ourselves
        });
        // Connection errors are already logged by the limit source, which uses
        // the same broker, so only subscribe problems are reported here.
        this.client.on('connect', () => {
            this.client!.subscribe(this.opts.metersTopic, (err) => {
                if (err) this.report(`subscribe to ${this.opts.metersTopic} failed: ${err.message}`);
            });
        });
        this.client.on('error', () => {});
        this.client.on('message', (topic, payload) => {
            if (topic === this.opts.metersTopic) this.onMessage(payload.toString('utf8'));
        });
    }

    async stop(): Promise<void> {
        const client = this.client;
        this.client = undefined;
        await client?.endAsync();
    }

    // Public so a test can feed it messages without a broker.
    onMessage(text: string, now = Date.now()): void {
        let sample: OdeSiteSample;
        try {
            sample = parseOdeMetersMessage(text);
        } catch (err) {
            this.report(`ignored message on ${this.opts.metersTopic}: ${(err as Error).message}`);
            return;
        }
        if (this.lastProblem) this.log('reading the site meter from ODE again');
        this.lastProblem = undefined;

        // First sample: baseline only (it could be from a meter that died long
        // ago). Same date as last time: nothing new was read.
        const isNew = this.lastDateMs !== undefined && sample.dateMs !== this.lastDateMs;
        this.lastDateMs = sample.dateMs;
        // Stamped as a bit older than it is, for the same reason as REST (see
        // SAMPLE_MAX_AGE_MS): it arrives just after ODE read the meter.
        if (isNew) addReading(this.readings, { at: now - SAMPLE_MAX_AGE_MS, watts: sample.watts });
    }

    private report(problem: string): void {
        if (problem !== this.lastProblem) this.log(problem);
        this.lastProblem = problem;
    }
}

export interface OdeSiteSample {
    dateMs: number;
    watts: number; // positive = importing, negative = exporting
}

/**
 * Check ODE's status response and pull out the site sample. Throws on anything
 * we can't trust: a wrong number here would hand the chargers power the site
 * doesn't have. Strict on the fields we use, relaxed on the rest.
 */
export function parseOdeStatus(text: string): OdeSiteSample {
    let status: unknown;
    try {
        status = JSON.parse(text);
    } catch {
        throw new Error('not JSON');
    }
    if (!isObject(status)) throw new Error('not a JSON object');
    if (status.running !== true) throw new Error("ODE's coordinator isn't running");
    return parseSiteSample(status.siteSample, 'siteSample');
}

/**
 * Same for ODE's `<topic>/meters` MQTT message (newer ODE):
 *   { "site": { "date": "...", "realPower": { "net": 1200, ... }, ... } | null,
 *     "solar": ..., "load": ... }
 * We only use `site`: the chargers' draw is already in it, and Bridge works
 * out the house from site minus chargers.
 */
export function parseOdeMetersMessage(text: string): OdeSiteSample {
    let msg: unknown;
    try {
        msg = JSON.parse(text);
    } catch {
        throw new Error('not JSON');
    }
    if (!isObject(msg)) throw new Error('not a JSON object');
    return parseSiteSample(msg.site, 'site');
}

// The site sample has the same shape in both places.
function parseSiteSample(sample: unknown, name: string): OdeSiteSample {
    // null until ODE's first good meter read.
    if (sample === null) throw new Error('ODE has no site sample yet (is its meter connected?)');
    if (!isObject(sample)) throw new Error(`no "${name}" object`);
    const dateMs = typeof sample.date === 'string' ? Date.parse(sample.date) : NaN;
    if (Number.isNaN(dateMs)) throw new Error(`${name}.date must be a date, got ${JSON.stringify(sample.date)}`);
    const net = isObject(sample.realPower) ? sample.realPower.net : undefined;
    if (typeof net !== 'number' || !Number.isFinite(net)) {
        throw new Error(`${name}.realPower.net must be a number (W), got ${JSON.stringify(net)}`);
    }
    return { dateMs, watts: net };
}

function isObject(x: unknown): x is Record<string, unknown> {
    return typeof x === 'object' && x !== null && !Array.isArray(x);
}

// fetch() says only "fetch failed"; the useful part is in `cause`. (Connection
// refused on Windows is an AggregateError with an empty message, so use its code.)
function describe(err: unknown): string {
    const e = err as Error & { cause?: Error & { code?: string } };
    if (e.name === 'AbortError') return 'timed out';
    return e.cause?.code ?? (e.cause?.message || e.message);
}
