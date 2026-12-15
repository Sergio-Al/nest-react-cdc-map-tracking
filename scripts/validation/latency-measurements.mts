/**
 * Latency measurements for the requirements that state a numeric threshold
 * (thesis evidence). Black-box timings against the running stack:
 *
 *   gps      RNF1 / HU06  position sent to Traccar → 'position:update' on the dashboard WebSocket
 *   arrival  HU04         confirming position sent → 'visit:update' (arrived) on the WebSocket
 *   cdc      RF10         MySQL commit → row visible in the PostgreSQL cache
 *   osrm     RNF4         OSRM distance/duration matrix for 25 points
 *   kpis     RNF7         historical KPI queries over a 30-day range
 *   redis    RNF8         Redis latest-position / geo lookups
 *
 * All clocks are this machine's: client, backend and containers share one host
 * (local Docker stack), so figures exclude real network distance and are not
 * production numbers.
 *
 * It uses the drivers already installed in tracking-service (pg, mysql2, ioredis)
 * and the frontend (socket.io-client), and reads connection settings from the repo's .env. Side effects: ~100 GPS
 * fixes and one small route for the test driver (today), and a temporary change
 * of one customer's phone in MySQL, restored at the end.
 *
 * Usage: node scripts/validation/latency-measurements.mts [--only gps,cdc,...]
 */
import { parseArgs } from 'node:util';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, '..', '..');
const require = createRequire(join(repo, 'tracking-service', 'package.json'));
const { io } = createRequire(join(repo, 'fleetview-live-main', 'package.json'))('socket.io-client');
const { Client: PgClient } = require('pg');
const mysql = require('mysql2/promise');
const Redis = require('ioredis');

const { values: opts } = parseArgs({
  options: {
    api: { type: 'string', default: 'http://localhost:3000' },
    osmand: { type: 'string', default: 'http://localhost:5055' },
    osrm: { type: 'string', default: 'http://localhost:5003' },
    email: { type: 'string', default: 'admin@tenant1.com' },
    password: { type: 'string', default: 'admin123' },
    tenant: { type: 'string', default: 'tenant-1' },
    device: { type: 'string', default: 'DEV005' },
    only: { type: 'string' },
  },
});
const API = opts.api!.replace(/\/$/, '') + '/api';
const only = opts.only ? new Set(opts.only.split(',')) : null;
const wants = (k: string) => !only || only.has(k);

const env: Record<string, string> = {};
for (const line of readFileSync(join(repo, '.env'), 'utf8').split('\n')) {
  const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
  if (m) env[m[1]] = m[2].replace(/^["']|["']$/g, '');
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const now = () => performance.now();
function stats(xs: number[]) {
  const s = [...xs].sort((a, b) => a - b);
  const q = (p: number) => s[Math.min(s.length - 1, Math.ceil(s.length * p) - 1)];
  const r = (x: number) => Math.round(x * 100) / 100;
  return {
    n: s.length,
    min: r(s[0]),
    mean: r(s.reduce((a, b) => a + b, 0) / s.length),
    p50: r(q(0.5)),
    p95: r(q(0.95)),
    p99: r(q(0.99)),
    max: r(s[s.length - 1]),
  };
}
type Stats = ReturnType<typeof stats>;
const fmt = (s: Stats, unit = 'ms') =>
  `n=${s.n}  mean ${s.mean}  p50 ${s.p50}  p95 ${s.p95}  p99 ${s.p99}  max ${s.max} ${unit}`;

let token = '';
async function login(): Promise<void> {
  const res = await fetch(`${API}/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: opts.email, password: opts.password, tenantId: opts.tenant }),
  });
  if (!res.ok) throw new Error(`Login failed (${res.status})`);
  token = ((await res.json()) as { accessToken: string }).accessToken;
}
async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status}: ${await res.text()}`);
  const text = await res.text();
  return (text ? JSON.parse(text) : null) as T;
}

/** Send one OsmAnd fix; resolves with the send time and Traccar's response time. */
async function sendFix(lat: number, lon: number, kmh: number, tsSec: number): Promise<{ t0: number; ackMs: number }> {
  const q = new URLSearchParams({
    id: opts.device!,
    lat: lat.toFixed(6),
    lon: lon.toFixed(6),
    timestamp: String(tsSec),
    speed: (kmh / 1.852).toFixed(1),
    bearing: '0',
    altitude: '3640',
    accuracy: '5',
  });
  const t0 = now();
  const res = await fetch(`${opts.osmand}/?${q}`, { method: 'POST' });
  if (!res.ok) throw new Error(`Traccar rejected the fix (${res.status})`);
  return { t0, ackMs: now() - t0 };
}

const todayLocal = () => new Date(Date.now() - 4 * 3600 * 1000).toISOString().slice(0, 10);
type Customer = { id: number; name: string; latitude: number; longitude: number };
type Driver = { id: string; name: string; deviceId: string | null };

const results: Record<string, unknown> = {};
const lines: string[] = [];
function report(title: string, body: string[]): void {
  lines.push('', title, ...body.map((b) => '  ' + b));
  console.log(['', title, ...body.map((b) => '  ' + b)].join('\n'));
}

// ── RNF1 / HU06: GPS end to end ──────────────────────────────
async function measureGps(socket: any, driver: Driver): Promise<void> {
  const N = 100;
  const pending = new Map<number, number>(); // fix epoch second → send time
  const latencies: number[] = [];
  const acks: number[] = [];
  const onPos = (p: { driverId: string; time: string }) => {
    if (p.driverId !== driver.id) return;
    const sec = Math.round(Date.parse(p.time) / 1000);
    const t0 = pending.get(sec);
    if (t0 != null) {
      latencies.push(now() - t0);
      pending.delete(sec);
    }
  };
  socket.on('position:update', onPos);
  // A spot away from every customer fence; one fix per second (OsmAnd timestamps are whole seconds).
  let lastSec = 0;
  for (let i = 0; i < N; i++) {
    let sec = Math.floor(Date.now() / 1000);
    if (sec <= lastSec) sec = lastSec + 1;
    lastSec = sec;
    const sent = sendFix(-16.4705 + i * 0.00001, -68.1605, 20, sec);
    // Register the send time before awaiting, so a fast broadcast is not missed.
    pending.set(sec, now());
    const { t0, ackMs } = await sent;
    if (pending.has(sec)) pending.set(sec, t0);
    acks.push(ackMs);
    await sleep(1000);
  }
  await sleep(3000);
  socket.off('position:update', onPos);
  const s = stats(latencies);
  const under500 = latencies.filter((x) => x < 500).length;
  const under1000 = latencies.filter((x) => x < 1000).length;
  results.gpsEndToEnd = {
    requirement: 'RNF1 < 500 ms; HU06 < 1 s',
    path: 'HTTP POST to Traccar (OsmAnd) → Traccar forward → webhook → Kafka → enrichment → Kafka → WebSocket client',
    fixesSent: N,
    received: latencies.length,
    lost: pending.size,
    latencyMs: s,
    pctUnder500ms: Math.round((under500 / N) * 1000) / 10,
    pctUnder1s: Math.round((under1000 / N) * 1000) / 10,
    traccarAckMs: stats(acks),
  };
  report('GPS end to end — position sent to Traccar → position:update on the WebSocket (RNF1 < 500 ms, HU06 < 1 s)', [
    `sent ${N}, received ${latencies.length}, not received ${pending.size}`,
    fmt(s),
    `under 500 ms: ${under500}/${N}; under 1 s: ${under1000}/${N}`,
    `Traccar HTTP acknowledgement alone: ${fmt(stats(acks))}`,
  ]);
}

// ── HU04: arrival notification ───────────────────────────────
async function measureArrival(socket: any, driver: Driver, customers: Map<number, Customer>): Promise<void> {
  const stopIds = [1004, 1013, 1020, 1005, 1008];
  const today = todayLocal();
  const open = (await api<{ status: string; scheduledDate: string }[]>('GET', `/visits/driver/${driver.id}`)).filter(
    (v) => v.scheduledDate >= today && ['pending', 'en_route', 'arrived', 'in_progress'].includes(v.status),
  );
  if (open.length) throw new Error(`${driver.name} has open visits today — arrival measurement skipped`);
  // One route per driver per day: reuse today's route if the driver already has one.
  const existing = (await api<{ id: string; scheduledDate: string; status: string }[]>('GET', `/routes?from=${today}&to=${today}`))
    .find((r: any) => r.driverId === driver.id && r.status !== 'cancelled');
  const route =
    existing ??
    (await api<{ id: string }>('POST', '/routes', {
      tenantId: opts.tenant,
      driverId: driver.id,
      scheduledDate: today,
      returnToDepot: false,
    }));
  const taken = (await api<{ sequenceNumber: number }[]>('GET', `/visits/route/${route.id}`)).reduce(
    (m, v) => Math.max(m, v.sequenceNumber),
    0,
  );
  const visits: { id: string }[] = [];
  for (let i = 0; i < stopIds.length; i++) {
    visits.push(
      await api('POST', '/visits', {
        tenantId: opts.tenant,
        routeId: route.id,
        driverId: driver.id,
        customerId: stopIds[i],
        sequenceNumber: taken + i + 1,
        scheduledDate: today,
      }),
    );
  }
  await api('PATCH', `/routes/${route.id}`, { status: 'in_progress' });

  const latencies: number[] = [];
  const detail: Record<string, unknown>[] = [];
  let lastSec = 0;
  const nextSec = () => {
    let sec = Math.floor(Date.now() / 1000);
    if (sec <= lastSec) sec = lastSec + 1;
    return (lastSec = sec);
  };
  for (let i = 0; i < visits.length; i++) {
    const c = customers.get(stopIds[i])!;
    let arrivedAt: number | null = null;
    const onVisit = (e: { visitId: string; currentStatus: string }) => {
      if (e.visitId === visits[i].id && e.currentStatus === 'arrived' && arrivedAt == null) arrivedAt = now();
    };
    socket.on('visit:update', onVisit);
    // Parked fixes at the customer every 5 s until the arrival event shows up.
    let lastSend = 0;
    let firstSend = 0;
    let fixes = 0;
    while (arrivedAt == null && fixes < 16) {
      const { t0 } = await sendFix(c.latitude, c.longitude, 0, nextSec());
      lastSend = t0;
      if (!firstSend) firstSend = t0;
      fixes++;
      const until = now() + 5000;
      while (arrivedAt == null && now() < until) await sleep(5);
    }
    socket.off('visit:update', onVisit);
    if (arrivedAt == null) throw new Error(`No arrival event for ${c.name} after ${fixes} parked fixes`);
    const ms = arrivedAt - lastSend;
    latencies.push(ms);
    detail.push({
      customer: c.name,
      parkedFixes: fixes,
      confirmingFixToEventMs: Math.round(ms),
      firstParkedFixToEventS: Math.round((arrivedAt - firstSend) / 100) / 10,
    });
    await api('PATCH', `/visits/${visits[i].id}/status`, { status: 'in_progress' });
    await api('PATCH', `/visits/${visits[i].id}/status`, { status: 'completed', notes: 'latency measurement' });
    // Leave the fence so the visit gets its departure (3 fixes beyond radius + 50 m).
    for (let k = 0; k < 4; k++) {
      await sendFix(c.latitude + 0.006, c.longitude, 25, nextSec());
      await sleep(1100);
    }
  }
  const s = stats(latencies);
  results.arrivalNotification = {
    requirement: 'HU04 < 1 s from detection',
    path: 'confirming position sent to Traccar → webhook → Kafka → enrichment confirms the stop → visit event → WebSocket client',
    latencyMs: s,
    perStop: detail,
    note: 'The stop itself is confirmed about 20 s after the vehicle parks (confirmation window); this figure is the notification delay once the confirming position is sent.',
  };
  report('Arrival notification — confirming position sent → visit:update (arrived) on the WebSocket (HU04 < 1 s)', [
    fmt(s),
    ...detail.map((d) => JSON.stringify(d)),
  ]);
}

// ── RF10: CDC ────────────────────────────────────────────────
async function measureCdc(): Promise<void> {
  const N = 30;
  const customerId = 1038;
  const my = await mysql.createConnection({
    host: '127.0.0.1',
    port: 3306,
    user: env.MYSQL_USER,
    password: env.MYSQL_PASSWORD,
    database: env.MYSQL_DATABASE,
  });
  const pg = new PgClient({
    host: '127.0.0.1',
    port: 5432,
    user: env.CACHE_DB_USER,
    password: env.CACHE_DB_PASSWORD,
    database: env.CACHE_DB_NAME,
  });
  await pg.connect();
  const [rows] = await my.query('SELECT phone FROM customers WHERE id = ?', [customerId]);
  if (!rows.length) throw new Error(`Customer ${customerId} not in MySQL`);
  const original: string = rows[0].phone;
  const fromCommit: number[] = [];
  const fromStatement: number[] = [];
  try {
    for (let i = 0; i < N; i++) {
      const value = `7${String(Date.now()).slice(-7)}`;
      const tStmt = now();
      await my.query('UPDATE customers SET phone = ? WHERE id = ?', [value, customerId]); // autocommit
      const tCommit = now();
      const deadline = tCommit + 15_000;
      for (;;) {
        const r = await pg.query('SELECT phone FROM customers_cache WHERE id = $1', [customerId]);
        if (r.rows[0]?.phone === value) break;
        if (now() > deadline) throw new Error('CDC change not visible in PostgreSQL after 15 s');
      }
      const t1 = now();
      fromCommit.push(t1 - tCommit);
      fromStatement.push(t1 - tStmt);
      await sleep(700);
    }
  } finally {
    await my.query('UPDATE customers SET phone = ? WHERE id = ?', [original, customerId]);
    await my.end();
    await pg.end();
  }
  const s = stats(fromCommit);
  results.cdc = {
    requirement: 'RF10 / HU < 1 s from the change in MySQL to the PostgreSQL cache',
    path: 'MySQL UPDATE (commit acknowledged) → binlog → Debezium → Kafka cdc.customers → CdcConsumerService → PostgreSQL upsert visible to a query',
    table: 'customers',
    latencyFromCommitMs: s,
    latencyFromStatementStartMs: stats(fromStatement),
    under1s: fromCommit.filter((x) => x < 1000).length,
    pollNote: 'PostgreSQL is polled back-to-back on one connection (sub-millisecond per query), so the figure is an upper bound by at most one poll.',
  };
  report('CDC — MySQL commit → row visible in the PostgreSQL cache (RF10 < 1 s)', [
    fmt(s),
    `under 1 s: ${fromCommit.filter((x) => x < 1000).length}/${N}`,
  ]);
}

// ── RNF4: OSRM ───────────────────────────────────────────────
async function measureOsrm(customers: Map<number, Customer>): Promise<void> {
  const base = [...customers.values()].filter((c) => c.id >= 1001 && c.id <= 1020);
  const points = [...base, ...base.slice(0, 5).map((c) => ({ ...c, latitude: c.latitude + 0.002, longitude: c.longitude + 0.002 }))];
  if (points.length !== 25) throw new Error(`Expected 25 points, got ${points.length}`);
  const coords = points.map((c) => `${c.longitude},${c.latitude}`).join(';');
  const url = `${opts.osrm}/table/v1/driving/${coords}?annotations=distance,duration`;
  const times: number[] = [];
  for (let i = 0; i < 55; i++) {
    const t0 = now();
    const res = await fetch(url);
    const body = (await res.json()) as { code: string; durations: number[][] };
    const ms = now() - t0;
    if (body.code !== 'Ok' || body.durations.length !== 25) throw new Error(`OSRM table failed: ${body.code}`);
    if (i >= 5) times.push(ms); // first 5 are warm-up
  }
  const s = stats(times);
  results.osrmMatrix = { requirement: 'RNF4 < 200 ms for up to 25 points', points: 25, cells: 625, latencyMs: s };
  report('OSRM — 25 × 25 distance/duration matrix, HTTP round trip (RNF4 < 200 ms)', [fmt(s)]);
}

// ── RNF7: KPIs ───────────────────────────────────────────────
async function measureKpis(): Promise<void> {
  const to = todayLocal();
  const from = new Date(Date.parse(to) - 29 * 86400_000).toISOString().slice(0, 10);
  const out: Record<string, unknown> = { requirement: 'RNF7 / HU < 2 s for ranges up to 30 days', range: `${from}..${to}` };
  const body: string[] = [`range ${from}..${to} (30 days)`];
  for (const path of ['/history/stats', '/history/visits']) {
    const times: number[] = [];
    let rows = 0;
    for (let i = 0; i < 23; i++) {
      const t0 = now();
      const data = await api<unknown[]>('GET', `${path}?from=${from}&to=${to}`);
      const ms = now() - t0;
      rows = Array.isArray(data) ? data.length : 0;
      if (i >= 3) times.push(ms);
    }
    const s = stats(times);
    out[path] = { rowsReturned: rows, latencyMs: s };
    body.push(`GET ${path}: ${rows} rows — ${fmt(s)}`);
  }
  // What the queries run against.
  const psql = (sql: string) =>
    execFileSync('docker', ['exec', 'timescale', 'psql', '-U', 'timescale', '-d', 'tracking_history', '-Atc', sql], {
      encoding: 'utf8',
    }).trim();
  const data = {
    enrichedPositionsRows: Number(psql('SELECT count(*) FROM enriched_positions')),
    visitCompletionsRows: Number(psql('SELECT count(*) FROM visit_completions')),
    driverDailyStatsRows: Number(psql('SELECT count(*) FROM driver_daily_stats')),
    continuousAggregates: psql('SELECT view_name FROM timescaledb_information.continuous_aggregates').split('\n'),
    compressionPolicies: psql(
      "SELECT hypertable_name || ': compress_after ' || (config->>'compress_after') FROM timescaledb_information.jobs WHERE proc_name = 'policy_compression'",
    ).split('\n'),
  };
  out.dataVolume = data;
  body.push(
    `data volume: ${data.enrichedPositionsRows} positions, ${data.visitCompletionsRows} visit completions, ${data.driverDailyStatsRows} driver-day rows in the continuous aggregate`,
    `continuous aggregates: ${data.continuousAggregates.join(', ')}; compression: ${data.compressionPolicies.join('; ')}`,
  );
  results.kpis = out;
  report('Historical KPIs — API round trip over a 30-day range (RNF7 < 2 s)', body);
}

// ── RNF8: Redis ──────────────────────────────────────────────
async function measureRedis(driver: Driver): Promise<void> {
  const redis = new Redis({ host: '127.0.0.1', port: 6379, password: env.REDIS_PASSWORD, lazyConnect: true });
  await redis.connect();
  const posKey = `pos:driver:${driver.id}`;
  const geoKey = `geo:drivers:${opts.tenant}`;
  const ttl = await redis.ttl(posKey);
  const geoMembers = await redis.zcard(geoKey);
  const run = async (fn: () => Promise<unknown>) => {
    for (let i = 0; i < 200; i++) await fn();
    const times: number[] = [];
    for (let i = 0; i < 5000; i++) {
      const t0 = now();
      await fn();
      times.push(now() - t0);
    }
    return stats(times);
  };
  const get = await run(() => redis.get(posKey));
  const geo = await run(() => redis.geosearch(geoKey, 'FROMLONLAT', -68.13, -16.5, 'BYRADIUS', 20, 'km', 'ASC'));
  await redis.quit();
  // Same commands measured inside the Redis container (no Docker port forwarding in the path).
  let inContainer = '';
  try {
    inContainer = execFileSync(
      'docker',
      ['exec', 'redis', 'redis-benchmark', '-a', env.REDIS_PASSWORD, '-q', '-c', '1', '-n', '20000', '-t', 'get,set'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    )
      .split(/\r?\n|\r/)
      .filter((l) => /requests per second/.test(l))
      .map((l) => l.trim())
      .join(' | ');
  } catch {
    inContainer = 'redis-benchmark not available';
  }
  results.redis = {
    requirement: 'RNF8 < 1 ms; latest position kept with a 5-minute TTL',
    latestPositionKey: posKey,
    ttlSeconds: ttl,
    geoIndexMembers: geoMembers,
    getLatestPositionMs: get,
    geoSearchMs: geo,
    measuredFrom: 'host process over the Docker-published port (round trip, single connection, sequential)',
    insideContainer: inContainer,
  };
  report('Redis — latest position and geo lookups, client round trip from the host (RNF8 < 1 ms)', [
    `GET ${posKey} (TTL now ${ttl} s): ${fmt(get)}`,
    `GEOSEARCH ${geoKey} (${geoMembers} members): ${fmt(geo)}`,
    `inside the container (redis-benchmark, 1 connection): ${inContainer}`,
  ]);
}

async function main(): Promise<void> {
  await login();
  const customers = new Map<number, Customer>(
    (await api<Customer[]>('GET', '/customers')).map((c) => [Number(c.id), { ...c, id: Number(c.id) }]),
  );
  const driver = (await api<Driver[]>('GET', '/drivers')).find((d) => d.deviceId === opts.device);
  if (!driver) throw new Error(`No driver paired with ${opts.device}`);
  const header = [
    `Latency measurements — ${new Date().toISOString()}`,
    'Local Docker stack + tracking-service on one development machine; client on the same host. Not production figures.',
  ];
  console.log(header.join('\n'));
  lines.push(...header);

  const socket = io(`${opts.api}/tracking`, { auth: { token }, transports: ['websocket'] });
  await new Promise<void>((resolve, reject) => {
    socket.on('connect', () => resolve());
    socket.on('connect_error', (e: Error) => reject(new Error(`WebSocket: ${e.message}`)));
  });
  await sleep(500); // server joins the tenant room during the handshake

  try {
    if (wants('gps')) await measureGps(socket, driver);
    if (wants('redis')) await measureRedis(driver); // right after gps: the position key is fresh
    if (wants('arrival')) await measureArrival(socket, driver, customers);
    if (wants('cdc')) await measureCdc();
    if (wants('osrm')) await measureOsrm(customers);
    if (wants('kpis')) await measureKpis();
  } finally {
    socket.close();
  }

  const dir = join(here, 'evidence');
  mkdirSync(dir, { recursive: true });
  const stamp = new Date(Date.now() - 4 * 3600 * 1000).toISOString().slice(0, 16).replace(':', '');
  const baseName = join(dir, `latency-${stamp}`);
  writeFileSync(`${baseName}.json`, JSON.stringify({ generatedAt: new Date().toISOString(), results }, null, 2));
  writeFileSync(`${baseName}.txt`, lines.join('\n') + '\n');
  console.log(`\nEvidence written to ${baseName}.{json,txt}`);
}

main().catch((err) => {
  console.error(`\n💥 ${(err as Error).message}`);
  process.exit(1);
});
