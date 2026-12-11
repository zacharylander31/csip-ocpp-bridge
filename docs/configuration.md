# Configuration reference

The bridge reads one config file at start-up. Start from an example:

- [`config.example.json`](../config.example.json): a real site, next to Open Dynamic Export (`ode-mqtt`).
- [`config.example.mock-csip.json`](../config.example.mock-csip.json): try it on one machine against `npm run mock-csip`.

## File location and format

- **Format:** JSON, with `//` and `/* */` comments allowed. JSON because Open Dynamic Export's config is JSON too (one format for an installer to learn), and it needs no parser library. Comments are stripped before parsing.
- **Where:** `./config.json` by default. Override with `--config <path>` (`npm start -- --config my.json`) or the `BRIDGE_CONFIG` environment variable. In Docker it's mounted at `/config/config.json`.
- **Check without starting:** `npm start -- --check`, or `docker compose run --rm bridge node dist/main.js --check`.
- **Secrets** never go in the file: config files get copied, pasted into bug reports and committed. They come from environment variables (in Docker: the `.env` file next to `docker-compose.yml`). The MQTT password is `BRIDGE_MQTT_PASSWORD`; each charger's password is in the variable its `passwordEnv` names. A `password` key in the file is an error.
- Changes need a restart (`docker compose restart bridge`).

## Options

### `limitSource`: where the site's import limit comes from

`type` picks one of two sources.

**`"type": "ode-mqtt"`**: follow Open Dynamic Export's MQTT output (real sites).

| Option | Type | Default | Required | What it does |
|---|---|---|---|---|
| `url` | string | — | yes | The MQTT broker ODE publishes to (ODE's `publish.mqtt.host`), e.g. `mqtt://mosquitto:1883`. `mqtt://`, `mqtts://`, `ws://` or `wss://`. |
| `topic` | string | — | yes | ODE's `publish.mqtt.topic`. The bridge reads `<topic>/csipAus`. |
| `csipAusTopic` | string | `<topic>/csipAus` | no | Only if ODE's `publish.mqtt.csipAus` is set to something else. |
| `username` | string | none | no | Broker login. The password comes from `BRIDGE_MQTT_PASSWORD`. |
| `commsLostAfterMs` | integer ≥ 2000 | 10000 | no | No valid message for this long = comms lost: the default limit applies. ODE publishes about once a second. |
| `fallbackImportLimitW` | number ≥ 0 | none | **recommended** | The import limit (W) used on comms loss if the bridge never saw the network's default (e.g. it started during a control). Use the import limit in your connection agreement, the same as ODE's `fixedDefault.importLimitWatts`. Without it, comms loss in that case removes the caps. A warning is logged if it's missing. Newer ODE sends its default (`defaultLimits`) in every message, so this is then only used when ODE has no default at all. |
| `networkLostAfterMs` | integer ≥ 0 | none | no | Newer ODE only (it sends `connected`). ODE has said it can't reach the network for this long = comms lost: the default limit applies. Unset: only logged, and the bridge keeps following ODE's cached schedule, as ODE itself does. Check your network's comms-loss rule before setting it. |

**`"type": "csip"`**: the bridge's built-in CSIP-AUS client. **No TLS or certificates: for the mock server only.** A warning is logged if `url` is plain `http://` to anything but localhost.

| Option | Type | Default | Required | What it does |
|---|---|---|---|---|
| `url` | string | — | yes | Server base URL, e.g. `http://localhost:8080`. The client starts at `<url>/dcap` and follows links from there. |
| `pen` | string | `00000000` | no | IANA Private Enterprise Number as 8 upper-case hex digits (ends every mRID the client creates for telemetry). |

With `csip`, the bridge also posts charger telemetry back to the server. With `ode-mqtt` it doesn't: ODE talks to the network.

### `siteMeter`: so chargers only get what the house isn't using

The network's limit is for the **whole site**. With a site meter, chargers share `limit − house load`, where house load = site meter − what the chargers report. It's negative when solar is exporting, which leaves the chargers more than the limit: right, because the site as a whole still imports no more than the limit.

**Without `siteMeter`, chargers share the whole limit and the site goes over it whenever the house draws.** A warning is logged at start-up if `ode-mqtt` has no site meter; leave it out only if the chargers are the only load on the connection.

Both types read the meter already set up in Open Dynamic Export. Any ODE meter works: positive = importing, negative = exporting.

`"type": "ode-mqtt"`: from ODE's `<topic>/meters` MQTT topic, on the `limitSource` broker (so `limitSource.type` must be `ode-mqtt`). **Newer ODE only** (main since Dec 2026, not in v0.20.0). Preferred when your ODE has it: no polling, and no blind spot (below).

`"type": "ode-rest"`: from ODE's REST API (`GET <url>/api/coordinator/status`). Works with any ODE.

| Option | Type | Default | Required | What it does |
|---|---|---|---|---|
| `metersTopic` | string | `<limitSource.topic>/meters` | no | `ode-mqtt` only. Only if ODE's `publish.mqtt.meters` is set to something else. |
| `url` | string | — | `ode-rest` | `ode-rest` only. ODE's address, no path, e.g. `http://open-dynamic-export:3000`. |
| `pollMs` | integer, 200–10000 | 1000 | no | `ode-rest` only. How often to read it. |
| `silentAfterMs` | integer ≥ 2000, > `pollMs` | 15000 | no | No **new** sample for this long (ODE down, or its meter dead, so its sample's date stopped changing) = silent: chargers get **0 W** until it's back, and `SITE METER SILENT` is logged. |
| `chargerIdleAfterMs` | integer ≥ 1000 | 15000 | no | A charger that hasn't reported power for this long counts as drawing 0 W. **Must be longer than the time between the charger's power reports**, or a charging car looks like house load and the charger gets throttled. The bridge asks chargers to report every 5 s, but some refuse: see [install.md](install.md#site-meter). |

**Why 0 W when the meter is silent:** the house could be using anything, and 0 W is the only share that can't put the site over the limit. The cost is that charging pauses whenever ODE is down or restarting. With ODE down the limit goes quiet too, so the default limit applies after `limitSource.commsLostAfterMs` (10 s) and chargers get 0 W after `silentAfterMs` (15 s). Charging resumes by itself.

**A blind spot (`ode-rest`):** ODE's `"mqtt"` meter type stamps a new date on its last message every time it's read, so the bridge can't tell when *that* meter has died. ODE's `sunspec`, `sma` and `powerwall2` meters don't have this problem, and newer ODE's meters topic (`ode-mqtt`) keeps the real time.

### `ocpp`: the server chargers connect to

| Option | Type | Default | Required | What it does |
|---|---|---|---|---|
| `port` | integer | 9000 | no | Chargers connect to `ws://<host>:<port>/<charger id>`. In Docker, keep it matching the `ports:` line in `docker-compose.yml`. |
| `bootWaitMs` | integer ≤ 60000 | 2000 | no | After a charger reconnects, how long to wait for a BootNotification before re-sending its cap anyway (it only lost its connection). |

Both OCPP 1.6J and 2.0.1 are always accepted.

### `chargerDefaults` and `chargers`

`chargers` is the list of chargers the bridge manages (at least one). The site limit is split equally between them. Each entry needs an `id`; every other setting falls back to `chargerDefaults`, then to the built-in default.

| Option | Type | Default | Where | What it does |
|---|---|---|---|---|
| `id` | string | — | `chargers` only, required | The charger's OCPP identity: the last part of its URL. 1–48 characters from `A-Z a-z 0-9 . _ ~ : @ \| * + -`. Must be unique. |
| `passwordEnv` | environment variable name | none | `chargers` only | OCPP Security Profile 1: the name of the environment variable holding this charger's password, e.g. `"BRIDGE_CP1_PASSWORD"`. The charger must then send that password (HTTP Basic auth, username = its id) or it's refused with HTTP 401. The password must be 16–40 printable ASCII characters with no spaces (OCPP's limits); letters, digits, `-` and `_` are safest. Start-up fails if the variable is unset or the password is invalid (the error never shows the password). Without `passwordEnv` the charger connects without a password. Not allowed in `chargerDefaults`: give each charger its own. See [install.md](install.md#charger-passwords-ocpp-security-profile-1), including why this is not encryption. |
| `rateUnit` | `"W"` or `"A"` | `"W"` | both | What the charger accepts in a charging profile. Many chargers only take amps. A charger that rejects every cap usually has this wrong. |
| `phases` | `1` or `3` | `1` | both | Phases wired to the charger. Amps limits are per phase. |
| `voltage` | number, 180–260 | 230 | both | Nominal volts per phase. Only decides whether a W charger's share is below the minimum current (`minAmpsPerPhase`). |
| `maxVoltage` | number, 180–260, ≥ `voltage` | 253 | both | The highest the supply can reach, per phase: W shares are turned into amps at this voltage. A car draws amps × the *real* voltage, and Australian supply often sits at 240–250 V; 253 V is the top of AS 60038 (230 V +10%), so an amps cap worked out at 253 V stays within the share at any legal voltage. The cost is a slightly lower cap (at 240 V real, about 5% under the share). **Leave it at 253**; a warning is logged for amps chargers below that. |
| `ampStep` | number, > 0 and ≤ 10 | 1 | both | Amps are rounded **down** to a multiple of this. 1 A is safe: OCPP 1.6's schema rejects values like 6.3 A (floating-point `multipleOf: 0.1`). |
| `minAmpsPerPhase` | number, 0–32 | 6 | both | Below this a car stops charging (IEC 61851), so a smaller share is sent as 0 (pause). That's 1380 W single-phase, 4140 W three-phase at 230 V. 0 = no minimum. |

Chargers not in the list are **refused** at the handshake (HTTP 404) and logged as `REJECTED charger "<id>"`, at most once a minute per id. A charger with a `passwordEnv` that sends no password or the wrong one is refused with HTTP 401, logged the same way.

### `bridge`: timings

| Option | Type | Default | Required | What it does |
|---|---|---|---|---|
| `pollMs` | integer ≥ 1000 | 1000 (`ode-mqtt`), 60000 (`csip`) | no | `csip`: how often to poll the server. `ode-mqtt`: how often to check that messages are still arriving (they're pushed, not polled). |
| `tickMs` | integer, 100–60000 | 1000 | no | How often to recompute each charger's share and send any change. |
| `commsLostAfterMs` | integer ≥ 2000 | 3 × `pollMs` | no | `csip` only: no good poll for this long = comms lost, the default control applies. Must be longer than `pollMs`. For `ode-mqtt`, use `limitSource.commsLostAfterMs` (setting this one is an error). |

### `log`

| Option | Type | Default | What it does |
|---|---|---|---|
| `level` | `"debug"`, `"info"`, `"warn"`, `"error"` | `"info"` | Lowest level printed. Warnings and errors go to stderr. |
| `format` | `"text"` or `"json"` | `"text"` | `text`: `2026-10-23T05:12:00.123Z INFO  [bridge] message`. `json`: `{"time":…,"level":…,"component":…,"msg":…}` per line. |

Timestamps are UTC. The same warning repeated within a minute is printed once, then once a minute with a count.

### Not configurable yet

- A site meter other than ODE's (reading SunSpec/Modbus directly, for a site without ODE).
- OCPP Security Profiles 2 and 3 (TLS, `wss://`, client certificates). Profile 1 (passwords, `passwordEnv`) is supported, but without TLS the password crosses the network in plain text.
- Setting a charger's password from the bridge (2.0.1 `SetVariables` / 1.6 `ChangeConfiguration`); set it in the charger's own settings.
- Reading a charger's W/A and phase capabilities from the charger instead of from this file.

## Validation errors

The bridge checks the whole file before starting anything. If anything is wrong it lists **every** problem, with its path, and exits with code 2 instead of guessing:

```
2026-10-23T04:48:34.980Z ERROR [main] config.json is not valid, not starting:
2026-10-23T04:48:34.981Z ERROR [main]   - limitSource.password must not be in the config file: set the BRIDGE_MQTT_PASSWORD environment variable instead
2026-10-23T04:48:34.981Z ERROR [main]   - chargers[0].phase is not a known option (expected one of: id, rateUnit, phases, voltage, maxVoltage, ampStep, minAmpsPerPhase)
2026-10-23T04:48:34.981Z ERROR [main]   - chargers[1].id "CP1" is used twice
```

Unknown options are errors on purpose: a typo like `phase` for `phases` would otherwise silently fall back to the default. JSON syntax errors give the position (`not valid JSON: Expected ',' or '}' after property value in JSON at position 13 (line 3 column 3)`); line numbers count comments, since they're blanked out, not removed.

Warnings (the bridge still starts) are logged at `WARN` after the config loads: no `fallbackImportLimitW`, `ode-mqtt` with no `siteMeter`, an amps charger with `maxVoltage` below 253 V, a username without a password, plain-http `csip` to a remote host, some chargers with a `passwordEnv` and some without, two chargers sharing one password variable, or a charger password that is exactly 40 hex digits (some OCPP 1.6 chargers treat that as a hex-encoded binary key and send different bytes).
