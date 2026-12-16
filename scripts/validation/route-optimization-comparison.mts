/**
 * Route-optimization comparison (thesis evidence).
 *
 * Compares the distance and driving time of manually ordered visit sequences
 * against the sequence returned by the OR-Tools solver, for the same set of
 * La Paz customers, and measures how long the optimization takes.
 *
 * It calls OSRM (/table) and the OR-Tools solver (/optimize) directly with the
 * same request the backend builds in route-optimizer.service.ts (distance as
 * the cost, 10 min service time per stop, no time windows, 2 s solver limit).
 * Nothing is written to any database.
 *
 * "Manual" has no single definition, so four baselines are reported:
 *   - registration order: customers in the order they were created (by id);
 *   - grouped by zone: the order a dispatcher gets by sorting stops by district;
 *   - nearest neighbour: always go to the closest remaining stop in a straight
 *     line — what a person does by eye on a map; the strongest manual baseline;
 *   - random orders: 1,000 seeded permutations (mean / best / worst).
 *
 * One fixed set of customers per size says little about how much the result
 * depends on which customers are on the route, so the comparison against the
 * nearest-neighbour order is repeated over `--samples` random customer sets
 * per size (seeded; drawn from the seeded La Paz customers, depot excluded) and
 * the mean and standard deviation of the reduction are reported.
 *
 * Distances and times are OSRM estimates over the OpenStreetMap road network
 * (free-flow speeds; no traffic, no elevation). They are planned figures, not
 * measurements of driven routes.
 *
 * Usage: node scripts/validation/route-optimization-comparison.mts
 */
import { parseArgs } from 'node:util';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const { values: opts } = parseArgs({
  options: {
    api: { type: 'string', default: 'http://localhost:3000' },
    osrm: { type: 'string', default: 'http://localhost:5003' },
    solver: { type: 'string', default: 'http://localhost:5002' },
    email: { type: 'string', default: 'admin@tenant1.com' },
    password: { type: 'string', default: 'admin123' },
    tenant: { type: 'string', default: 'tenant-1' },
    repeats: { type: 'string', default: '5' },
    samples: { type: 'string', default: '10' },
    'sample-seed': { type: 'string', default: '20261215' },
  },
});

const DEPOT_ID = 1019; // Deposito Industrial Achachicala
const CASES: { label: string; stops: number[] }[] = [
  { label: '8 stops', stops: [1001, 1002, 1003, 1004, 1005, 1006, 1007, 1008] },
  {
    label: '15 stops',
    stops: [1001, 1002, 1003, 1004, 1005, 1006, 1007, 1008, 1009, 1010, 1011, 1012, 1013, 1014, 1015],
  },
];
const SERVICE_TIME_S = 600; // same as the backend
const BACKEND_TIME_LIMIT_S = 2; // same as the backend
const TIME_LIMITS_S = [1, 2, 5];
const RANDOM_ORDERS = 1000;
const REPEATS = Number(opts.repeats);
const SAMPLES = Number(opts.samples);
const SAMPLE_SIZES = [8, 15];
const SAMPLE_POOL_IDS: [number, number] = [1001, 1020]; // seeded La Paz customers

type Customer = { id: number; name: string; zone: string | null; latitude: number; longitude: number };
type SolverResponse = {
  visit_order: number[];
  total_distance_meters: number;
  feasible: boolean;
  dropped_visits: number[];
  solver_status: string;
};

let seed = 20261214;
function rnd(): number {
  seed = (seed + 0x6d2b79f5) >>> 0;
  let t = seed;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}

/** Nearest-neighbour order by straight-line distance, starting at the depot (index 0). */
function nearestNeighbour(points: Customer[]): number[] {
  const order: number[] = [];
  const remaining = new Set(points.map((_, i) => i).slice(1));
  let at = 0;
  while (remaining.size) {
    let best = -1;
    let bestD = Infinity;
    for (const i of remaining) {
      const d = straightLineM(points[at], points[i]);
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    }
    order.push(best);
    remaining.delete(best);
    at = best;
  }
  return order;
}

function meanSd(xs: number[]): { mean: number; sd: number; min: number; max: number } {
  const r1 = (x: number) => Math.round(x * 10) / 10;
  const mean = xs.reduce((a, b) => a + b, 0) / xs.length;
  const sd = xs.length > 1 ? Math.sqrt(xs.reduce((a, x) => a + (x - mean) ** 2, 0) / (xs.length - 1)) : 0;
  return { mean: r1(mean), sd: r1(sd), min: r1(Math.min(...xs)), max: r1(Math.max(...xs)) };
}

async function loadCustomers(): Promise<Map<number, Customer>> {
  const base = opts.api!.replace(/\/$/, '') + '/api';
  const login = await fetch(`${base}/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: opts.email, password: opts.password, tenantId: opts.tenant }),
  });
  if (!login.ok) throw new Error(`Login failed (${login.status})`);
  const { accessToken } = (await login.json()) as { accessToken: string };
  const res = await fetch(`${base}/customers`, { headers: { authorization: `Bearer ${accessToken}` } });
  if (!res.ok) throw new Error(`GET /customers → ${res.status}`);
  return new Map(((await res.json()) as Customer[]).map((c) => [Number(c.id), { ...c, id: Number(c.id) }]));
}

async function osrmTable(points: Customer[]): Promise<{ dist: number[][]; time: number[][]; ms: number }> {
  const coords = points.map((c) => `${c.longitude},${c.latitude}`).join(';');
  const t0 = performance.now();
  const res = await fetch(`${opts.osrm}/table/v1/driving/${coords}?annotations=distance,duration`);
  const body = (await res.json()) as { code: string; distances: number[][]; durations: number[][] };
  const ms = performance.now() - t0;
  if (!res.ok || body.code !== 'Ok') throw new Error(`OSRM table failed: ${body.code}`);
  return {
    dist: body.distances.map((r) => r.map(Math.round)),
    time: body.durations.map((r) => r.map(Math.round)),
    ms,
  };
}

async function solve(
  dist: number[][],
  time: number[][],
  returnToDepot: boolean,
  limitS: number,
): Promise<{ order: number[]; status: string; ms: number }> {
  const n = dist.length;
  const t0 = performance.now();
  const res = await fetch(`${opts.solver}/optimize`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      distance_matrix: dist,
      time_matrix: time,
      time_windows: Array(n).fill(null),
      service_times: [0, ...Array(n - 1).fill(SERVICE_TIME_S)],
      depot: 0,
      num_vehicles: 1,
      max_route_duration: null,
      solver_time_limit_seconds: limitS,
      return_to_depot: returnToDepot,
    }),
  });
  const ms = performance.now() - t0;
  if (!res.ok) throw new Error(`Solver → ${res.status}: ${await res.text()}`);
  const body = (await res.json()) as SolverResponse;
  if (!body.feasible || body.dropped_visits.length) throw new Error(`Solver result not usable: ${body.solver_status}`);
  // visit_order holds matrix indexes; keep only the stops (drop the depot if present).
  return { order: body.visit_order.filter((i) => i !== 0), status: body.solver_status, ms };
}

/** Driving distance (m) and driving time (s, without service time) of a stop order. */
function cost(order: number[], dist: number[][], time: number[][], returnToDepot: boolean): { m: number; s: number } {
  let m = 0;
  let s = 0;
  let prev = 0;
  for (const i of order) {
    m += dist[prev][i];
    s += time[prev][i];
    prev = i;
  }
  if (returnToDepot) {
    m += dist[prev][0];
    s += time[prev][0];
  }
  return { m, s };
}

function straightLineM(a: Customer, b: Customer): number {
  const rad = (d: number) => (d * Math.PI) / 180;
  const h =
    Math.sin(rad(b.latitude - a.latitude) / 2) ** 2 +
    Math.cos(rad(a.latitude)) * Math.cos(rad(b.latitude)) * Math.sin(rad(b.longitude - a.longitude) / 2) ** 2;
  return 2 * 6_371_000 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}

const km = (m: number) => Math.round(m / 10) / 100;
const min = (s: number) => Math.round(s / 6) / 10;
const pctLess = (base: number, opt: number) => Math.round((1 - opt / base) * 1000) / 10;

async function main(): Promise<void> {
  const customers = await loadCustomers();
  const depot = customers.get(DEPOT_ID);
  if (!depot) throw new Error(`Depot customer ${DEPOT_ID} not found`);
  const results: Record<string, unknown>[] = [];
  const lines: string[] = [
    `Route-optimization comparison — ${new Date().toISOString()}`,
    `Depot: ${depot.name}. Distances/times: OSRM over OpenStreetMap (free-flow, no traffic, no elevation).`,
    `Solver: OR-Tools, distance cost, PATH_CHEAPEST_ARC + GUIDED_LOCAL_SEARCH, ${SERVICE_TIME_S / 60} min service per stop.`,
  ];

  for (const c of CASES) {
    const stops = c.stops.map((id) => {
      const cust = customers.get(id);
      if (!cust) throw new Error(`Customer ${id} not found`);
      return cust;
    });
    const points = [depot, ...stops];
    const { dist, time } = await osrmTable(points);
    const idx = stops.map((_, i) => i + 1);

    for (const returnToDepot of [true, false]) {
      // Manual baselines
      const registration = idx;
      const byZone = [...idx].sort(
        (a, b) => (points[a].zone ?? '').localeCompare(points[b].zone ?? '') || points[a].id - points[b].id,
      );
      const nearest = nearestNeighbour(points);
      const randomCosts: { m: number; s: number }[] = [];
      for (let r = 0; r < RANDOM_ORDERS; r++) {
        const p = [...idx];
        for (let i = p.length - 1; i > 0; i--) {
          const j = Math.floor(rnd() * (i + 1));
          [p[i], p[j]] = [p[j], p[i]];
        }
        randomCosts.push(cost(p, dist, time, returnToDepot));
      }
      const mean = (f: (x: { m: number; s: number }) => number) =>
        randomCosts.reduce((a, x) => a + f(x), 0) / randomCosts.length;

      // Optimized, at each solver time limit
      const byLimit: Record<string, unknown>[] = [];
      let optimized: { m: number; s: number } | null = null;
      let optimizedOrder: number[] = [];
      for (const limitS of TIME_LIMITS_S) {
        const r = await solve(dist, time, returnToDepot, limitS);
        const k = cost(r.order, dist, time, returnToDepot);
        byLimit.push({ limitS, km: km(k.m), min: min(k.s), solverMs: Math.round(r.ms), status: r.status });
        if (limitS === BACKEND_TIME_LIMIT_S) {
          optimized = k;
          optimizedOrder = r.order;
        }
      }

      // End-to-end optimization time as the backend performs it: OSRM table + solver.
      const timings: number[] = [];
      for (let i = 0; i < REPEATS; i++) {
        const t0 = performance.now();
        const m = await osrmTable(points);
        await solve(m.dist, m.time, returnToDepot, BACKEND_TIME_LIMIT_S);
        timings.push(performance.now() - t0);
      }
      const osrmMs = (await osrmTable(points)).ms;

      const reg = cost(registration, dist, time, returnToDepot);
      const zone = cost(byZone, dist, time, returnToDepot);
      const nn = cost(nearest, dist, time, returnToDepot);
      const rand = { m: mean((x) => x.m), s: mean((x) => x.s) };
      const randBest = Math.min(...randomCosts.map((x) => x.m));
      const randWorst = Math.max(...randomCosts.map((x) => x.m));
      const opt = optimized!;
      const row = {
        case: c.label,
        routeType: returnToDepot ? 'round trip (returns to depot)' : 'open (ends at last stop)',
        manual: {
          registrationOrder: { km: km(reg.m), min: min(reg.s) },
          groupedByZone: { km: km(zone.m), min: min(zone.s), order: byZone.map((i) => points[i].id) },
          nearestNeighbour: { km: km(nn.m), min: min(nn.s), order: nearest.map((i) => points[i].id) },
          randomOrders: { n: RANDOM_ORDERS, meanKm: km(rand.m), meanMin: min(rand.s), bestKm: km(randBest), worstKm: km(randWorst) },
        },
        optimized: { km: km(opt.m), min: min(opt.s), order: optimizedOrder.map((i) => points[i].id) },
        reductionPct: {
          vsRegistrationOrder: { km: pctLess(reg.m, opt.m), min: pctLess(reg.s, opt.s) },
          vsGroupedByZone: { km: pctLess(zone.m, opt.m), min: pctLess(zone.s, opt.s) },
          vsNearestNeighbour: { km: pctLess(nn.m, opt.m), min: pctLess(nn.s, opt.s) },
          vsRandomMean: { km: pctLess(rand.m, opt.m), min: pctLess(rand.s, opt.s) },
        },
        solutionBySolverTimeLimit: byLimit,
        optimizationTimeMs: {
          note: `OSRM table + solver with the backend's ${BACKEND_TIME_LIMIT_S} s limit; guided local search always uses the whole limit`,
          repeats: REPEATS,
          mean: Math.round(timings.reduce((a, b) => a + b, 0) / timings.length),
          max: Math.round(Math.max(...timings)),
          osrmTableMs: Math.round(osrmMs),
        },
      };
      results.push(row);
      lines.push(
        '',
        `${c.label} — ${row.routeType}`,
        `  manual, registration order : ${km(reg.m)} km, ${min(reg.s)} min driving`,
        `  manual, grouped by zone    : ${km(zone.m)} km, ${min(zone.s)} min driving`,
        `  manual, nearest neighbour  : ${km(nn.m)} km, ${min(nn.s)} min driving`,
        `  manual, random (n=${RANDOM_ORDERS})   : mean ${km(rand.m)} km, ${min(rand.s)} min (best ${km(randBest)} km, worst ${km(randWorst)} km)`,
        `  optimized (OR-Tools)       : ${km(opt.m)} km, ${min(opt.s)} min driving`,
        `  reduction vs registration  : ${row.reductionPct.vsRegistrationOrder.km} % km, ${row.reductionPct.vsRegistrationOrder.min} % min`,
        `  reduction vs zone-grouped  : ${row.reductionPct.vsGroupedByZone.km} % km, ${row.reductionPct.vsGroupedByZone.min} % min`,
        `  reduction vs nearest neigh.: ${row.reductionPct.vsNearestNeighbour.km} % km, ${row.reductionPct.vsNearestNeighbour.min} % min`,
        `  reduction vs random mean   : ${row.reductionPct.vsRandomMean.km} % km, ${row.reductionPct.vsRandomMean.min} % min`,
        `  solution by solver limit   : ${byLimit.map((b) => `${b.limitS}s→${b.km} km`).join(', ')}`,
        `  optimization time (OSRM table + solver @${BACKEND_TIME_LIMIT_S}s): mean ${row.optimizationTimeMs.mean} ms, max ${row.optimizationTimeMs.max} ms (OSRM table alone ${row.optimizationTimeMs.osrmTableMs} ms)`,
      );
    }
  }

  // ── Repeated over random customer sets ──
  // Own generator, so the figures above do not depend on --samples.
  let sampleSeed = Number(opts['sample-seed']) >>> 0;
  const sampleRnd = (): number => {
    sampleSeed = (sampleSeed + 0x6d2b79f5) >>> 0;
    let t = sampleSeed;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  // Only the seeded La Paz customers: the tenant also holds demo customers in
  // other cities, which OSRM would snap to the edge of the Bolivia extract.
  const pool = [...customers.values()]
    .filter((c) => c.id >= SAMPLE_POOL_IDS[0] && c.id <= SAMPLE_POOL_IDS[1] && c.id !== DEPOT_ID)
    .sort((a, b) => a.id - b.id);
  const sampled: Record<string, unknown>[] = [];
  if (SAMPLES > 0) {
    lines.push(
      '',
      `Repeated over ${SAMPLES} random customer sets per size (drawn from ${pool.length} customers, seed ${opts['sample-seed']}); optimized vs nearest neighbour, solver limit ${BACKEND_TIME_LIMIT_S} s`,
    );
  }
  for (const size of SAMPLES > 0 ? SAMPLE_SIZES : []) {
    const sets: Customer[][] = [];
    const seen = new Set<string>();
    while (sets.length < SAMPLES) {
      const p = [...pool];
      for (let i = p.length - 1; i > 0; i--) {
        const j = Math.floor(sampleRnd() * (i + 1));
        [p[i], p[j]] = [p[j], p[i]];
      }
      const set = p.slice(0, size).sort((a, b) => a.id - b.id);
      const key = set.map((c) => c.id).join(',');
      if (seen.has(key)) continue;
      seen.add(key);
      sets.push(set);
    }
    for (const returnToDepot of [true, false]) {
      const runs: Record<string, unknown>[] = [];
      for (const set of sets) {
        const points = [depot, ...set];
        const { dist, time } = await osrmTable(points);
        const nn = cost(nearestNeighbour(points), dist, time, returnToDepot);
        const r = await solve(dist, time, returnToDepot, BACKEND_TIME_LIMIT_S);
        const opt = cost(r.order, dist, time, returnToDepot);
        runs.push({
          customers: set.map((c) => c.id),
          nearestNeighbour: { km: km(nn.m), min: min(nn.s) },
          optimized: { km: km(opt.m), min: min(opt.s) },
          reductionPct: { km: pctLess(nn.m, opt.m), min: pctLess(nn.s, opt.s) },
        });
      }
      const red = (k: 'km' | 'min') => runs.map((x) => (x.reductionPct as { km: number; min: number })[k]);
      const kmStat = meanSd(red('km'));
      const minStat = meanSd(red('min'));
      const routeType = returnToDepot ? 'round trip (returns to depot)' : 'open (ends at last stop)';
      sampled.push({
        stops: size,
        routeType,
        samples: SAMPLES,
        reductionVsNearestNeighbourPct: { km: kmStat, min: minStat },
        setsWhereOptimizedIsNotShorter: red('km').filter((x) => x <= 0).length,
        setsWhereOptimizedTakesLonger: red('min').filter((x) => x < 0).length,
        runs,
      });
      lines.push(
        `  ${size} stops — ${routeType}`,
        `    distance reduction: mean ${kmStat.mean} %, sd ${kmStat.sd}, min ${kmStat.min} %, max ${kmStat.max} %`,
        `    driving-time reduction: mean ${minStat.mean} %, sd ${minStat.sd}, min ${minStat.min} %, max ${minStat.max} %`,
        `    per set (km %): ${red('km').join(', ')}`,
        `    per set (min %): ${red('min').join(', ')}`,
      );
    }
  }

  console.log(lines.join('\n'));
  const dir = join(dirname(fileURLToPath(import.meta.url)), 'evidence');
  mkdirSync(dir, { recursive: true });
  const stamp = new Date(Date.now() - 4 * 3600 * 1000).toISOString().slice(0, 16).replace(':', '');
  const baseName = join(dir, `route-optimization-${stamp}`);
  writeFileSync(`${baseName}.json`, JSON.stringify({ generatedAt: new Date().toISOString(), results, sampled }, null, 2));
  writeFileSync(`${baseName}.txt`, lines.join('\n') + '\n');
  console.log(`\nEvidence written to ${baseName}.{json,txt}`);
}

main().catch((err) => {
  console.error(`\n💥 ${(err as Error).message}`);
  process.exit(1);
});
