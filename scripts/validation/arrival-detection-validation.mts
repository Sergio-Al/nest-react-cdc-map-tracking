/**
 * Arrival-detection validation (thesis SMART indicators).
 *
 * Drives scripted test routes through the LIVE pipeline (OsmAnd → Traccar →
 * webhook → Kafka → enrichment → PostgreSQL) while keeping a reference log of
 * what each simulated vehicle really did, then compares the reference against
 * what the system recorded:
 *
 *   1. Arrival detection — % of reference events classified correctly. Events
 *      are real stops (must be detected) and pass-bys, where the vehicle drives
 *      through the customer's geofence without stopping (must NOT be detected).
 *   2. Dwell-time error — |system (departed_at − arrived_at) − reference dwell|.
 *   3. Sequence compliance — % of the planned sequence the system recorded as
 *      executed in the planned order.
 *
 * It also replays the same fixes through the previous rule (arrival on the
 * first fix inside the fence, timestamps at detection time) to quantify what
 * the confirmation rule changed.
 *
 * The run is simulated, not a field test: positions follow real streets (OSRM)
 * with GPS noise, in real time, but no physical vehicle or phone is involved.
 *
 * Requirements: Node >= 22.18, the Docker stack up, tracking-service on :3000.
 * It creates its own routes for today on the tenant's paired drivers; drivers
 * with open visits today are skipped.
 *
 * Usage:
 *   node scripts/validation/arrival-detection-validation.mts            # full run (~60 min)
 *   node scripts/validation/arrival-detection-validation.mts --smoke    # 1 driver, 2 stops
 */
import { parseArgs } from 'node:util';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const { values: opts } = parseArgs({
  options: {
    api: { type: 'string', default: 'http://localhost:3000' },
    osmand: { type: 'string', default: 'http://localhost:5055' },
    osrm: { type: 'string', default: 'http://localhost:5003' },
    email: { type: 'string', default: 'admin@tenant1.com' },
    password: { type: 'string', default: 'admin123' },
    tenant: { type: 'string', default: 'tenant-1' },
    seed: { type: 'string', default: '20261213' },
    smoke: { type: 'boolean', default: false },
  },
});
const API = opts.api!.replace(/\/$/, '') + '/api';

// ── Scenario ─────────────────────────────────────────────────
// One entry per driver (matched by paired device id). `passBy` lists the stop
// indexes that get a drive-through before the real stop; `skip` is a stop the
// driver never visits and reports as skipped.
type DriverScenario = { device: string; intervalS: number; customers: number[]; passBy: number[]; skip?: number };
const SCENARIO: DriverScenario[] = opts.smoke
  ? [{ device: 'ABC-1234', intervalS: 10, customers: [1001, 1015], passBy: [1] }]
  : [
      { device: 'ABC-1234', intervalS: 10, customers: [1001, 1015, 1008, 1005, 1006], passBy: [0, 1, 3] },
      { device: 'DEV002', intervalS: 30, customers: [1017, 1012, 1019, 1018], passBy: [1, 2], skip: 3 },
      { device: 'DEV004', intervalS: 10, customers: [1002, 1003, 1007, 1011, 1009], passBy: [0, 2, 4] },
      { device: 'DEV005', intervalS: 30, customers: [1020, 1013, 1004, 1014], passBy: [1, 3] },
    ];
const DWELL_RANGE_S: [number, number] = opts.smoke ? [60, 90] : [90, 240];
const CRUISE_RANGE_KMH: [number, number] = [24, 38];
const PASS_BY_OVERSHOOT_M = 400; // how far past the fence edge a pass-by continues
const GPS_NOISE_SD_M = 6;
const PARKING_OFFSET_MAX_M = 20;
const ACCEL_MS2 = 1.0;
const MIN_MOVING_KMH = 6;
// Mirrors of the backend rules (enrichment.service.ts), used only for the
// previous-rule replay and for sizing the exit leg.
const DEPARTURE_MARGIN_M = 50;
const DEPARTURE_CONSECUTIVE_FIXES = 3;
const EXIT_EXTRA_M = 450;
// SMART thresholds being checked.
const TARGET_ARRIVAL_PCT = 95;
const TARGET_DWELL_ERR_S = 180;
const TARGET_SEQUENCE_PCT = 85;

// Deterministic scenario randomness (dwell lengths, speeds, noise).
let rngState = Number(opts.seed) >>> 0;
function rnd(): number {
  rngState = (rngState + 0x6d2b79f5) >>> 0;
  let t = rngState;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
const uniform = (a: number, b: number) => a + rnd() * (b - a);
const gauss = () => Math.sqrt(-2 * Math.log(1 - rnd())) * Math.cos(2 * Math.PI * rnd());

// ── Types ────────────────────────────────────────────────────
type LatLon = { lat: number; lon: number };
type Customer = { id: number; name: string; latitude: number; longitude: number; geofenceRadiusMeters: number };
type Driver = { id: string; name: string; deviceId: string | null };
type Visit = {
  id: string;
  customerId: number;
  sequenceNumber: number;
  status: string;
  arrivedAt: string | null;
  departedAt: string | null;
  scheduledDate: string;
};
type Fix = { t: number; lat: number; lon: number; kmh: number };
type RefEvent = {
  type: 'stop' | 'pass-by' | 'skipped';
  driver: string;
  intervalS: number;
  visitId: string;
  sequence: number;
  customer: string;
  radiusM: number;
  /** stop: parked from/to. pass-by: drive-through window. (epoch ms) */
  fromMs: number;
  toMs: number;
  fixesInsideFence?: number;
  detectionLatencyS?: number | null;
  falseArrival?: boolean;
  missedArrival?: boolean;
};

// ── HTTP ─────────────────────────────────────────────────────
let accessToken = '';
async function login(): Promise<void> {
  const res = await fetch(`${API}/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: opts.email, password: opts.password, tenantId: opts.tenant }),
  });
  if (!res.ok) throw new Error(`Login failed (${res.status}): ${await res.text()}`);
  accessToken = ((await res.json()) as { accessToken: string }).accessToken;
}
async function api<T>(method: string, path: string, body?: unknown, retried = false): Promise<T> {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${accessToken}`,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (res.status === 401 && !retried) {
    await login();
    return api<T>(method, path, body, true);
  }
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status}: ${await res.text()}`);
  return (await res.json()) as T;
}

// ── Geo ──────────────────────────────────────────────────────
const R = 6_371_000;
const rad = (d: number) => (d * Math.PI) / 180;
function distanceM(a: LatLon, b: LatLon): number {
  const dLat = rad(b.lat - a.lat);
  const dLon = rad(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}
function offset(p: LatLon, northM: number, eastM: number): LatLon {
  return {
    lat: p.lat + (northM / R) * (180 / Math.PI),
    lon: p.lon + ((eastM / R) * (180 / Math.PI)) / Math.cos(rad(p.lat)),
  };
}
const noisy = (p: LatLon) => offset(p, gauss() * GPS_NOISE_SD_M, gauss() * GPS_NOISE_SD_M);
function bearingDeg(a: LatLon, b: LatLon): number {
  const y = Math.sin(rad(b.lon - a.lon)) * Math.cos(rad(b.lat));
  const x =
    Math.cos(rad(a.lat)) * Math.sin(rad(b.lat)) -
    Math.sin(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.cos(rad(b.lon - a.lon));
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}
function cumulative(coords: LatLon[]): number[] {
  const cum = [0];
  for (let i = 1; i < coords.length; i++) cum.push(cum[i - 1] + distanceM(coords[i - 1], coords[i]));
  return cum;
}
function pointAlong(coords: LatLon[], cum: number[], s: number): { p: LatLon; heading: number } {
  let i = 1;
  while (i < cum.length - 1 && cum[i] < s) i++;
  const seg = cum[i] - cum[i - 1] || 1;
  const f = Math.min(1, Math.max(0, (s - cum[i - 1]) / seg));
  const a = coords[i - 1];
  const b = coords[i];
  return { p: { lat: a.lat + (b.lat - a.lat) * f, lon: a.lon + (b.lon - a.lon) * f }, heading: bearingDeg(a, b) };
}
async function osrm(from: LatLon, to: LatLon): Promise<LatLon[]> {
  const url = `${opts.osrm}/route/v1/driving/${from.lon},${from.lat};${to.lon},${to.lat}?overview=full&geometries=geojson`;
  const res = await fetch(url);
  const body = (await res.json()) as { code: string; routes?: { geometry: { coordinates: [number, number][] } }[] };
  if (!res.ok || body.code !== 'Ok' || !body.routes?.length) throw new Error(`OSRM ${body.code} for ${url}`);
  return [from, ...body.routes[0].geometry.coordinates.map(([lon, lat]) => ({ lat, lon })), to];
}
function truncate(coords: LatLon[], maxM: number): LatLon[] {
  const cum = cumulative(coords);
  if (cum[cum.length - 1] <= maxM) return coords;
  const out = [coords[0]];
  for (let i = 1; i < coords.length && cum[i] < maxM; i++) out.push(coords[i]);
  out.push(pointAlong(coords, cum, maxM).p);
  return out;
}

const sleep = (s: number) => new Promise((r) => setTimeout(r, s * 1000));
const LOCAL_OFFSET_MS = -4 * 3600 * 1000; // America/La_Paz, no DST
const todayLocal = () => new Date(Date.now() + LOCAL_OFFSET_MS).toISOString().slice(0, 10);
const hms = (ms: number) => new Date(ms + LOCAL_OFFSET_MS).toISOString().slice(11, 19);

// ── One simulated vehicle ────────────────────────────────────
class Vehicle {
  readonly fixes: Fix[] = [];
  readonly events: RefEvent[] = [];
  private pos: LatLon;
  private readonly sc: DriverScenario;
  private readonly driver: Driver;
  private readonly visits: Visit[];
  private readonly customers: Map<number, Customer>;

  constructor(sc: DriverScenario, driver: Driver, visits: Visit[], customers: Map<number, Customer>, start: LatLon) {
    this.sc = sc;
    this.driver = driver;
    this.visits = visits;
    this.customers = customers;
    this.pos = start;
  }

  private log(msg: string): void {
    console.log(`${hms(Date.now())} [${this.driver.name}] ${msg}`);
  }

  private async send(p: LatLon, kmh: number, heading: number): Promise<void> {
    const sent = noisy(p);
    const t = Math.floor(Date.now() / 1000);
    const q = new URLSearchParams({
      id: this.sc.device,
      lat: sent.lat.toFixed(6),
      lon: sent.lon.toFixed(6),
      timestamp: String(t),
      speed: (kmh / 1.852).toFixed(1), // OsmAnd speed is in knots
      bearing: heading.toFixed(0),
      altitude: '3640',
      accuracy: '8',
    });
    const res = await fetch(`${opts.osmand}/?${q}`, { method: 'POST' });
    if (!res.ok) throw new Error(`Traccar rejected fix for ${this.sc.device} (${res.status})`);
    this.fixes.push({ t: t * 1000, lat: sent.lat, lon: sent.lon, kmh });
    this.pos = p;
    await sleep(this.sc.intervalS);
  }

  /** Drive a polyline: accelerate, cruise with traffic noise, brake only at its end. */
  private async drive(coords: LatLon[]): Promise<void> {
    const cum = cumulative(coords);
    const meters = cum[cum.length - 1];
    const cruiseMs = uniform(...CRUISE_RANGE_KMH) / 3.6;
    let s = 0;
    let v = 0;
    while (s < meters) {
      const target = cruiseMs * uniform(0.88, 1.12);
      const brakeCap = Math.sqrt(2 * ACCEL_MS2 * (meters - s)) + MIN_MOVING_KMH / 3.6;
      v = Math.min(target, v + ACCEL_MS2 * this.sc.intervalS, brakeCap);
      if (rnd() < 0.04) v = 0; // occasional red light / hold-up
      s = Math.min(meters, s + v * this.sc.intervalS);
      const { p, heading } = pointAlong(coords, cum, s);
      await this.send(p, v * 3.6, heading);
    }
  }

  private fixesInside(c: Customer, fromMs: number, toMs: number): number {
    const center = { lat: c.latitude, lon: c.longitude };
    return this.fixes.filter(
      (f) => f.t >= fromMs && f.t <= toMs && distanceM(f, center) <= c.geofenceRadiusMeters,
    ).length;
  }

  private base(type: RefEvent['type'], visit: Visit, c: Customer): Omit<RefEvent, 'fromMs' | 'toMs'> {
    return {
      type,
      driver: this.driver.name,
      intervalS: this.sc.intervalS,
      visitId: visit.id,
      sequence: visit.sequenceNumber,
      customer: c.name,
      radiusM: c.geofenceRadiusMeters,
    };
  }

  /** Drive through the customer's fence without stopping, ending well beyond it. */
  private async passBy(visit: Visit, c: Customer): Promise<void> {
    const center = { lat: c.latitude, lon: c.longitude };
    const brg = rad(bearingDeg(this.pos, center));
    const overshoot = c.geofenceRadiusMeters + PASS_BY_OVERSHOOT_M;
    const beyond = offset(center, Math.cos(brg) * overshoot, Math.sin(brg) * overshoot);
    const coords = [...(await osrm(this.pos, center)), ...(await osrm(center, beyond)).slice(1)];
    this.log(`➡️  pass-by of #${visit.sequenceNumber} ${c.name} (no stop)`);
    const fromMs = Date.now();
    await this.drive(coords);
    const toMs = Date.now();
    const after = await api<Visit>('GET', `/visits/${visit.id}`);
    const falseArrival = after.arrivedAt != null;
    if (falseArrival) this.log(`❌ FALSE ARRIVAL recorded during the pass-by of ${c.name}`);
    this.events.push({
      ...this.base('pass-by', visit, c),
      fromMs,
      toMs,
      fixesInsideFence: this.fixesInside(c, fromMs, toMs),
      falseArrival,
    });
  }

  /** Drive to the customer, park for the scripted dwell, behave like the driver app. */
  private async stop(visit: Visit, c: Customer): Promise<void> {
    const center = { lat: c.latitude, lon: c.longitude };
    await this.drive(await osrm(this.pos, center));

    const dwellS = Math.round(uniform(...DWELL_RANGE_S));
    const a = uniform(0, 2 * Math.PI);
    const d = uniform(0, PARKING_OFFSET_MAX_M);
    const parkedAt = offset(center, Math.cos(a) * d, Math.sin(a) * d);
    this.log(`🅿️  stop at #${visit.sequenceNumber} ${c.name} — dwell ${dwellS}s`);

    const before = await api<Visit>('GET', `/visits/${visit.id}`);
    const alreadyArrived = before.arrivedAt != null; // a false arrival from the pass-by
    const fromMs = Date.now();
    let detectedMs: number | null = null;
    let status = before.status;
    while (Date.now() - fromMs < dwellS * 1000) {
      // Parked GPS speed is mostly 0 with occasional drift.
      const r = rnd();
      const kmh = r < 0.82 ? 0 : r < 0.98 ? uniform(0.5, 4) : uniform(5.5, 8);
      await this.send(parkedAt, kmh, 0);
      if (detectedMs == null && !alreadyArrived) {
        const cur = await api<Visit>('GET', `/visits/${visit.id}`);
        status = cur.status;
        if (cur.arrivedAt != null) {
          detectedMs = Date.now();
          this.log(`✅ arrival detected after ${Math.round((detectedMs - fromMs) / 1000)}s`);
          await api('PATCH', `/visits/${visit.id}/status`, { status: 'in_progress' });
        }
      }
    }
    const missed = detectedMs == null && !alreadyArrived;
    if (missed) {
      this.log(`❌ MISSED ARRIVAL at ${c.name} (status ${status}) — marking arrived manually to continue`);
      await api('PATCH', `/visits/${visit.id}/status`, { status: 'arrived' });
    }
    await api('PATCH', `/visits/${visit.id}/status`, {
      status: 'completed',
      notes: 'arrival-detection validation',
    });
    this.events.push({
      ...this.base('stop', visit, c),
      fromMs,
      toMs: Date.now(), // the vehicle pulls away now
      detectionLatencyS: detectedMs == null ? null : Math.round((detectedMs - fromMs) / 1000),
      missedArrival: missed,
    });
  }

  async run(): Promise<void> {
    for (let i = 0; i < this.visits.length; i++) {
      const visit = this.visits[i];
      const c = this.customers.get(visit.customerId)!;
      if (this.sc.skip === i) {
        await api('PATCH', `/visits/${visit.id}/status`, { status: 'skipped', notes: 'arrival-detection validation' });
        this.log(`⏭️  #${visit.sequenceNumber} ${c.name} skipped (not visited)`);
        this.events.push({ ...this.base('skipped', visit, c), fromMs: Date.now(), toMs: Date.now() });
        continue;
      }
      if (this.sc.passBy.includes(i)) await this.passBy(visit, c);
      await this.stop(visit, c);
    }
    // Drive off so the last stop's auto-departure fires.
    const last = this.customers.get(this.visits[this.visits.length - 1].customerId)!;
    const away = offset(this.pos, 1500, 0);
    await this.drive(truncate(await osrm(this.pos, away), last.geofenceRadiusMeters + DEPARTURE_MARGIN_M + EXIT_EXTRA_M));
    for (let i = 0; i < DEPARTURE_CONSECUTIVE_FIXES + 1; i++) await this.send(this.pos, 0, 0);
    this.log('🏁 route finished');
  }
}

// ── Previous-rule replay ─────────────────────────────────────
/**
 * What the previous rule would have recorded for one visit from the same fixes:
 * arrival at the first fix inside the fence once the visit became the driver's
 * next target, departure at the 3rd consecutive fix beyond radius + 50 m.
 */
function replayPreviousRule(fixes: Fix[], c: Customer, eligibleFromMs: number): { arrMs: number | null; depMs: number | null } {
  const center = { lat: c.latitude, lon: c.longitude };
  let arrMs: number | null = null;
  let streak = 0;
  for (const f of fixes) {
    if (f.t < eligibleFromMs) continue;
    const d = distanceM(f, center);
    if (arrMs == null) {
      if (d <= c.geofenceRadiusMeters) arrMs = f.t;
      continue;
    }
    if (d <= c.geofenceRadiusMeters + DEPARTURE_MARGIN_M) {
      streak = 0;
    } else if (++streak >= DEPARTURE_CONSECUTIVE_FIXES) {
      return { arrMs, depMs: f.t };
    }
  }
  return { arrMs, depMs: null };
}

// ── Main ─────────────────────────────────────────────────────
async function main(): Promise<void> {
  await login();
  const customers = new Map<number, Customer>(
    (await api<Customer[]>('GET', '/customers')).map((c) => [Number(c.id), { ...c, id: Number(c.id) }]),
  );
  const drivers = await api<Driver[]>('GET', '/drivers');
  const today = todayLocal();
  const startedAt = new Date();
  console.log(`Arrival-detection validation — ${today} (La Paz), seed ${opts.seed}${opts.smoke ? ', SMOKE' : ''}`);

  const vehicles: { v: Vehicle; routeId: string; sc: DriverScenario; driver: Driver }[] = [];
  for (const sc of SCENARIO) {
    const driver = drivers.find((d) => d.deviceId === sc.device);
    if (!driver) throw new Error(`No driver paired with device ${sc.device}`);
    const open = (await api<Visit[]>('GET', `/visits/driver/${driver.id}`)).filter(
      (v) => v.scheduledDate >= today && ['pending', 'en_route', 'arrived', 'in_progress'].includes(v.status),
    );
    if (open.length) throw new Error(`${driver.name} has ${open.length} open visit(s) today — finish or cancel them first.`);
    for (const id of sc.customers) if (!customers.get(id)) throw new Error(`Customer ${id} not found`);

    const first = customers.get(sc.customers[0])!;
    const start = offset({ lat: first.latitude, lon: first.longitude }, 350, 150);
    const route = await api<{ id: string }>('POST', '/routes', {
      tenantId: opts.tenant,
      driverId: driver.id,
      scheduledDate: today,
      depotLat: start.lat,
      depotLon: start.lon,
      depotLabel: 'Validation start',
      returnToDepot: false,
    });
    const visits: Visit[] = [];
    for (let i = 0; i < sc.customers.length; i++) {
      const v = await api<Visit>('POST', '/visits', {
        tenantId: opts.tenant,
        routeId: route.id,
        driverId: driver.id,
        customerId: sc.customers[i],
        sequenceNumber: i + 1,
        scheduledDate: today,
      });
      visits.push({ ...v, customerId: Number(v.customerId) });
    }
    await api('PATCH', `/routes/${route.id}`, { status: 'in_progress' });
    console.log(`  ${driver.name} (${sc.device}, fix every ${sc.intervalS}s): route ${route.id}, ${visits.length} planned stops`);
    vehicles.push({ v: new Vehicle(sc, driver, visits, customers, start), routeId: route.id, sc, driver });
  }

  await Promise.all(vehicles.map(({ v }) => v.run()));
  await sleep(5); // let the last departures land

  // ── Compare reference vs system ──
  const rows: Record<string, unknown>[] = [];
  let stops = 0;
  let stopsDetected = 0;
  let passBys = 0;
  let passBysClean = 0;
  let prevRuleFalse = 0;
  let planned = 0;
  let inSequence = 0;
  const dwellErr: number[] = [];
  const prevDwellErr: number[] = [];
  const arrErr: number[] = [];
  const latencies: number[] = [];
  let noDeparture = 0;

  for (const { v, routeId, sc } of vehicles) {
    const sys = new Map((await api<Visit[]>('GET', `/visits/route/${routeId}`)).map((x) => [x.id, x]));
    planned += sc.customers.length;

    // Sequence: planned visits the system recorded as arrived, in planned order.
    const arrived = [...sys.values()]
      .filter((x) => x.arrivedAt)
      .sort((a, b) => Date.parse(a.arrivedAt!) - Date.parse(b.arrivedAt!));
    let lastSeq = 0;
    for (const x of arrived) {
      if (x.sequenceNumber > lastSeq) {
        inSequence++;
        lastSeq = x.sequenceNumber;
      }
    }

    let eligibleFromMs = 0;
    for (const e of v.events) {
      const s = sys.get(e.visitId)!;
      const c = customers.get(Number(s.customerId))!;
      const row: Record<string, unknown> = {
        driver: e.driver,
        intervalS: e.intervalS,
        seq: e.sequence,
        customer: e.customer,
        radiusM: e.radiusM,
        type: e.type,
      };
      if (e.type === 'pass-by') {
        passBys++;
        if (!e.falseArrival) passBysClean++;
        const prev = replayPreviousRule(v.fixes.filter((f) => f.t <= e.toMs), c, eligibleFromMs);
        if (prev.arrMs != null) prevRuleFalse++;
        Object.assign(row, {
          window: `${hms(e.fromMs)}–${hms(e.toMs)}`,
          fixesInsideFence: e.fixesInsideFence,
          systemArrival: e.falseArrival ? 'FALSE ARRIVAL' : 'none (correct)',
          previousRule: prev.arrMs != null ? 'false arrival' : 'none',
        });
      } else if (e.type === 'stop') {
        stops++;
        const refDwell = (e.toMs - e.fromMs) / 1000;
        const sysArr = s.arrivedAt ? Date.parse(s.arrivedAt) : null;
        const sysDep = s.departedAt ? Date.parse(s.departedAt) : null;
        // Correct detection: recorded automatically, while the vehicle was really parked there.
        const ok = !e.missedArrival && sysArr != null && sysArr >= e.fromMs - 60_000 && sysArr <= e.toMs;
        if (ok) stopsDetected++;
        if (e.detectionLatencyS != null) latencies.push(e.detectionLatencyS);
        let err: number | null = null;
        if (ok && sysDep != null) {
          err = Math.abs((sysDep - sysArr!) / 1000 - refDwell);
          dwellErr.push(err);
          arrErr.push(Math.abs(sysArr! - e.fromMs) / 1000);
        } else if (ok) noDeparture++;
        const prev = replayPreviousRule(v.fixes, c, eligibleFromMs);
        const prevErr = prev.arrMs != null && prev.depMs != null ? Math.abs((prev.depMs - prev.arrMs) / 1000 - refDwell) : null;
        if (prevErr != null) prevDwellErr.push(prevErr);
        Object.assign(row, {
          refArrival: hms(e.fromMs),
          refDeparture: hms(e.toMs),
          refDwellS: Math.round(refDwell),
          sysArrival: sysArr ? hms(sysArr) : '—',
          sysDeparture: sysDep ? hms(sysDep) : '—',
          sysDwellS: sysArr && sysDep ? Math.round((sysDep - sysArr) / 1000) : null,
          detected: ok,
          detectionLatencyS: e.detectionLatencyS,
          dwellErrorS: err == null ? null : Math.round(err),
          previousRuleDwellErrorS: prevErr == null ? null : Math.round(prevErr),
        });
        eligibleFromMs = e.toMs; // the next visit becomes the target once this one is completed
      } else {
        Object.assign(row, { systemStatus: s.status, systemArrival: s.arrivedAt ? 'arrived (wrong)' : 'none (correct)' });
        eligibleFromMs = e.toMs;
      }
      rows.push(row);
    }
  }

  const pct = (a: number, b: number) => (b ? Math.round((a / b) * 1000) / 10 : 0);
  const stat = (xs: number[]) => {
    if (!xs.length) return { n: 0, mean: null, p95: null, max: null };
    const s = [...xs].sort((a, b) => a - b);
    return {
      n: s.length,
      mean: Math.round((s.reduce((a, b) => a + b, 0) / s.length) * 10) / 10,
      p95: Math.round(s[Math.min(s.length - 1, Math.ceil(s.length * 0.95) - 1)] * 10) / 10,
      max: Math.round(s[s.length - 1] * 10) / 10,
    };
  };
  const events = stops + passBys;
  const correct = stopsDetected + passBysClean;
  const dwell = stat(dwellErr);
  const summary = {
    run: {
      startedAt: startedAt.toISOString(),
      finishedAt: new Date().toISOString(),
      localDate: today,
      seed: opts.seed,
      smoke: opts.smoke,
      kind: 'simulated run through the live pipeline (OsmAnd → Traccar → Kafka → enrichment → PostgreSQL)',
      gpsNoiseSdM: GPS_NOISE_SD_M,
      drivers: vehicles.map(({ sc, driver, routeId, v }) => ({
        driver: driver.name,
        device: sc.device,
        fixIntervalS: sc.intervalS,
        routeId,
        fixesSent: v.fixes.length,
      })),
    },
    arrivalDetection: {
      referenceEvents: events,
      correctlyClassified: correct,
      accuracyPct: pct(correct, events),
      targetPct: TARGET_ARRIVAL_PCT,
      met: pct(correct, events) >= TARGET_ARRIVAL_PCT,
      realStops: stops,
      realStopsDetected: stopsDetected,
      passBys,
      passBysWithoutFalseArrival: passBysClean,
      detectionLatencyS: stat(latencies),
      previousRule: {
        passBysWithFalseArrival: prevRuleFalse,
        accuracyPct: pct(stops + (passBys - prevRuleFalse), events),
      },
    },
    dwellTime: {
      absErrorS: dwell,
      arrivalTimeAbsErrorS: stat(arrErr),
      stopsWithoutDeparture: noDeparture,
      targetMaxS: TARGET_DWELL_ERR_S,
      met: dwell.max != null && dwell.max <= TARGET_DWELL_ERR_S && noDeparture === 0,
      previousRuleAbsErrorS: stat(prevDwellErr),
    },
    sequenceCompliance: {
      plannedVisits: planned,
      executedInPlannedOrder: inSequence,
      pct: pct(inSequence, planned),
      targetPct: TARGET_SEQUENCE_PCT,
      met: pct(inSequence, planned) >= TARGET_SEQUENCE_PCT,
    },
  };

  const lines = [
    `Arrival-detection validation — ${today} (La Paz)`,
    `Simulated run through the live pipeline; ${vehicles.length} vehicle(s), GPS noise sd ${GPS_NOISE_SD_M} m, seed ${opts.seed}`,
    '',
    `1. Arrival detection: ${correct}/${events} reference events classified correctly = ${summary.arrivalDetection.accuracyPct} % (target >= ${TARGET_ARRIVAL_PCT} %) ${summary.arrivalDetection.met ? 'MET' : 'NOT MET'}`,
    `     real stops detected: ${stopsDetected}/${stops}; pass-bys without false arrival: ${passBysClean}/${passBys}`,
    `     detection latency after parking (s): mean ${summary.arrivalDetection.detectionLatencyS.mean}, max ${summary.arrivalDetection.detectionLatencyS.max}`,
    `     previous rule (first fix inside the fence), same fixes: ${prevRuleFalse}/${passBys} pass-bys recorded as arrivals → ${summary.arrivalDetection.previousRule.accuracyPct} %`,
    `2. Dwell-time abs error (s): mean ${dwell.mean}, p95 ${dwell.p95}, max ${dwell.max} over ${dwell.n} stops (target <= ${TARGET_DWELL_ERR_S}) ${summary.dwellTime.met ? 'MET' : 'NOT MET'}`,
    `     stops without a recorded departure: ${noDeparture}`,
    `     previous rule, same fixes: mean ${summary.dwellTime.previousRuleAbsErrorS.mean}, max ${summary.dwellTime.previousRuleAbsErrorS.max}`,
    `3. Sequence compliance: ${inSequence}/${planned} planned visits executed in planned order = ${summary.sequenceCompliance.pct} % (target >= ${TARGET_SEQUENCE_PCT} %) ${summary.sequenceCompliance.met ? 'MET' : 'NOT MET'}`,
    '',
    'Per-event detail:',
    ...rows.map((r) => '  ' + JSON.stringify(r)),
  ];
  console.log('\n' + lines.join('\n'));

  const dir = join(dirname(fileURLToPath(import.meta.url)), 'evidence');
  mkdirSync(dir, { recursive: true });
  const stamp = new Date(Date.now() + LOCAL_OFFSET_MS).toISOString().slice(0, 16).replace(':', '');
  const baseName = join(dir, `arrival-detection-${stamp}${opts.smoke ? '-smoke' : ''}`);
  writeFileSync(`${baseName}.json`, JSON.stringify({ summary, events: rows }, null, 2));
  writeFileSync(`${baseName}.txt`, lines.join('\n') + '\n');
  console.log(`\nEvidence written to ${baseName}.{json,txt}`);
}

main().catch((err) => {
  console.error(`\n💥 ${(err as Error).message}`);
  process.exit(1);
});
