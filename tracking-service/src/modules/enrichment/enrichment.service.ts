import { Injectable, OnModuleInit, OnModuleDestroy, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { EachMessagePayload } from 'kafkajs';
import { KafkaConsumerService } from '../kafka/kafka-consumer.service';
import { KafkaProducerService } from '../kafka/kafka-producer.service';
import { RedisService } from '../redis/redis.service';
import { CustomerCacheService } from '../customers/customer-cache.service';
import { VisitsService } from '../visits/visits.service';
import { RoutesService } from '../routes/routes.service';
import { TimescaleService, EnrichedPositionRow } from '../timescale/timescale.service';
import { Driver } from '../drivers/entities/driver.entity';
import { DriverPosition } from '../drivers/entities/driver-position.entity';
import {
  haversineDistanceM,
  estimateEtaSeconds,
  isInsideGeofence,
} from './geo-utils';
import { RawGpsPosition, EnrichedPosition } from './enrichment.types';

const REDIS_LATEST_POS_TTL = 300; // 5 minutes
const REDIS_DRIVER_POS_PREFIX = 'pos:driver:';
const REDIS_GEO_KEY = 'geo:drivers';
const REDIS_ACTIVE_SET_PREFIX = 'active:drivers:'; // per-tenant ZSET, score = last-seen ms
const TIMESCALE_FLUSH_INTERVAL_MS = 1000;
const TIMESCALE_FLUSH_THRESHOLD = 100;
// Auto-departure hysteresis: the driver must be this far beyond the fence, for
// this many consecutive fixes, before the on-site visit is marked departed —
// so GPS jitter at the fence edge doesn't depart a driver who's still parked.
const DEPARTURE_MARGIN_M = 50;
const DEPARTURE_CONSECUTIVE_FIXES = 3;
// Auto-arrival confirmation: entering the fence is not enough — a vehicle that
// merely drives past the customer must not count as a visit. The arrival is
// confirmed once the driver has been STOPPED inside the fence (speed at or
// below ARRIVAL_MAX_SPEED_KMH on every fix) for ARRIVAL_MIN_STOP_S, or has
// stayed inside it for ARRIVAL_MIN_DWELL_S whatever the speed (covers devices
// that report a noisy/absent speed while parked). Time-based rather than
// fix-count-based so it behaves the same at 5 s and 30 s reporting intervals.
const ARRIVAL_MAX_SPEED_KMH = 5;
const ARRIVAL_MIN_STOP_S = 20;
const ARRIVAL_MIN_DWELL_S = 120;
// An arrival confirmed by a stop is provisional: a vehicle held up in traffic
// next to the customer stops inside the fence too. If it then leaves the fence
// less than this long after arriving, and nobody acted on the visit meanwhile
// (it is still plain 'arrived'), the arrival is withdrawn and the visit goes
// back to pending, so the real stop can still be detected later.
const ARRIVAL_MIN_VISIT_S = 120;
// A fix timestamp further than this from the server clock is not trusted for
// backdating arrival/departure times (device clock skew, replayed buffers).
const MAX_FIX_CLOCK_SKEW_MS = 10 * 60 * 1000;

/** Per-visit arrival candidate: when the driver entered the fence / stopped in it. */
interface ArrivalCandidate {
  insideSinceMs: number;
  stoppedSinceMs: number | null;
}

@Injectable()
export class EnrichmentService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(EnrichmentService.name);

  /** In-memory device→driver map for fast lookups */
  private deviceDriverMap = new Map<
    string,
    { driverId: string; tenantId: string; name: string }
  >();

  /** Reverse driver→device index so a changed/cleared device_id can evict its stale key. */
  private driverDeviceIndex = new Map<string, string>();

  /** Drivers already marked 'active' this process — skip the redundant per-message status UPDATE. */
  private activeDrivers = new Set<string>();

  /** Consecutive outside-fence fixes per on-site visit id (auto-departure hysteresis). */
  private departureStreaks = new Map<string, { count: number; firstOutsideMs: number }>();

  /** Unconfirmed arrivals per visit id (driver inside the fence, stop not yet confirmed). */
  private arrivalCandidates = new Map<string, ArrivalCandidate>();
  /** Visits arrived by the geofence and not yet departed → their arrival time (ms). */
  private provisionalArrivals = new Map<string, number>();

  /** Buffer of enriched rows pending a batched TimescaleDB write. */
  private timescaleBuffer: EnrichedPositionRow[] = [];
  private flushTimer?: NodeJS.Timeout;
  private activeResetTimer?: NodeJS.Timeout;

  constructor(
    private readonly kafkaConsumer: KafkaConsumerService,
    private readonly kafkaProducer: KafkaProducerService,
    private readonly redis: RedisService,
    private readonly customerCache: CustomerCacheService,
    private readonly visitsService: VisitsService,
    private readonly routesService: RoutesService,
    private readonly timescale: TimescaleService,
    @InjectRepository(Driver, 'cacheDb')
    private readonly driverRepo: Repository<Driver>,
    @InjectRepository(DriverPosition, 'cacheDb')
    private readonly driverPosRepo: Repository<DriverPosition>,
  ) {}

  async onModuleInit() {
    // Pre-load device→driver mapping
    await this.loadDeviceDriverMap();

    // Register as consumer for raw GPS positions (with retry + DLQ)
    this.kafkaConsumer.registerHandler({
      topic: 'gps.positions',
      fromBeginning: false,
      handler: this.handleRawPosition.bind(this),
      retryPolicy: { maxRetries: 3, baseDelayMs: 100 },
    });

    // Flush the TimescaleDB write buffer on an interval (also flushes early when
    // it hits the size threshold) — one transaction per batch instead of an
    // INSERT per position.
    this.flushTimer = setInterval(
      () => void this.flushTimescale(),
      TIMESCALE_FLUSH_INTERVAL_MS,
    );
    // Periodically forget the "already active" set so external status drift
    // (manual deactivate/reactivate) re-asserts within a few minutes.
    this.activeResetTimer = setInterval(
      () => this.activeDrivers.clear(),
      5 * 60 * 1000,
    );

    this.logger.log('Enrichment service initialized, consuming gps.positions');
  }

  async onModuleDestroy() {
    if (this.flushTimer) clearInterval(this.flushTimer);
    if (this.activeResetTimer) clearInterval(this.activeResetTimer);
    await this.flushTimescale(); // don't lose buffered history on shutdown
  }

  // ── Load driver mappings on startup ──────────────────────

  private async loadDeviceDriverMap(): Promise<void> {
    const drivers = await this.driverRepo.find();
    for (const d of drivers) {
      if (d.deviceId) {
        this.deviceDriverMap.set(d.deviceId, {
          driverId: d.id,
          tenantId: d.tenantId,
          name: d.name,
        });
        this.driverDeviceIndex.set(d.id, d.deviceId);
      }
    }
    this.logger.log(`Loaded ${this.deviceDriverMap.size} device→driver mappings`);
  }

  /**
   * Apply a driver insert/update to the in-memory map without a restart.
   * Called by the CDC consumer on `cdc.drivers` upserts. Handles a changed or
   * cleared device_id by evicting the driver's previous key first.
   */
  refreshDriverMapping(
    deviceId: string | null,
    driverId: string,
    tenantId: string,
    name: string,
  ): void {
    const prevDeviceId = this.driverDeviceIndex.get(driverId);
    if (prevDeviceId && prevDeviceId !== deviceId) {
      this.deviceDriverMap.delete(prevDeviceId);
    }

    if (deviceId) {
      this.deviceDriverMap.set(deviceId, { driverId, tenantId, name });
      this.driverDeviceIndex.set(driverId, deviceId);
      this.logger.debug(`Mapping updated: ${deviceId} → ${name} (${driverId})`);
    } else {
      // Driver no longer has a device — drop it from the lookup.
      this.driverDeviceIndex.delete(driverId);
    }
  }

  /** Remove a driver from the map (called by the CDC consumer on delete). */
  removeDriverMapping(driverId: string): void {
    const deviceId = this.driverDeviceIndex.get(driverId);
    if (deviceId) this.deviceDriverMap.delete(deviceId);
    this.driverDeviceIndex.delete(driverId);
    this.logger.debug(`Mapping removed for driver ${driverId}`);
  }

  // ── Main enrichment pipeline ─────────────────────────────

  private async handleRawPosition(payload: EachMessagePayload): Promise<void> {
    const raw: RawGpsPosition = JSON.parse(payload.message.value!.toString());

    // 1. Resolve driver from deviceId
    //    Traccar sends numeric deviceId; the driver mapping uses the
    //    human-readable uniqueId from attributes (e.g. "DEV001").
    const lookupKey =
      (raw.attributes?.uniqueId as string | undefined) ??
      String(raw.deviceId);

    const driverInfo = this.deviceDriverMap.get(lookupKey);
    if (!driverInfo) {
      this.logger.debug(`Unknown device ${lookupKey} (raw=${raw.deviceId}), skipping enrichment`);
      return;
    }

    const { driverId, tenantId, name: driverName } = driverInfo;
    const fixTimeMs = this.resolveFixTimeMs(raw);

    // 2. Get route & visit context. Route lookup is id-only (no visits eager-
    //    load) since the hot path only needs the id.
    const activeRouteId = await this.routesService.findActiveRouteIdByDriver(driverId);
    const currentVisit = await this.visitsService.getCurrentVisitForDriver(driverId);
    const nextVisit = await this.visitsService.getNextVisitForDriver(driverId);

    // 3. Calculate proximity to next customer
    let distanceToNextM: number | null = null;
    let etaToNextSec: number | null = null;
    let nextCustomerName: string | null = null;
    let nextCustomerLat: number | null = null;
    let nextCustomerLon: number | null = null;
    let insideGeofence = false;
    let geofenceCustomerId: number | null = null;
    let visitAutoArrival = false;

    const targetVisit = currentVisit || nextVisit;
    if (targetVisit) {
      const customer = await this.customerCache.getById(targetVisit.customerId);
      if (customer && customer.latitude != null && customer.longitude != null) {
        nextCustomerName = customer.name;
        nextCustomerLat = customer.latitude;
        nextCustomerLon = customer.longitude;

        distanceToNextM = haversineDistanceM(
          raw.latitude,
          raw.longitude,
          customer.latitude,
          customer.longitude,
        );
        etaToNextSec = estimateEtaSeconds(distanceToNextM, raw.speed);

        // Geofence detection
        insideGeofence = isInsideGeofence(
          raw.latitude,
          raw.longitude,
          customer.latitude,
          customer.longitude,
          customer.geofenceRadiusMeters,
        );

        const arrivable =
          nextVisit != null &&
          targetVisit === nextVisit &&
          (nextVisit.status === 'pending' || nextVisit.status === 'en_route');

        if (insideGeofence) {
          geofenceCustomerId = customer.id;
          // Auto-arrival: the next visit is pending/en_route and the driver is
          // inside ITS geofence. While a visit is in progress the fence being
          // checked is the current stop's — arriving the next visit there would
          // cascade down the whole route while the driver is still parked.
          if (arrivable) {
            const arrivedAtMs = this.confirmArrival(nextVisit!.id, raw.speed, fixTimeMs);
            if (arrivedAtMs != null) {
              try {
                await this.visitsService.markArrived(nextVisit!.id, new Date(arrivedAtMs));
                visitAutoArrival = true;
                this.provisionalArrivals.set(nextVisit!.id, arrivedAtMs);
                this.logger.log(
                  `Auto-arrival: driver ${driverName} arrived at ${customer.name} (visit ${nextVisit!.id})`,
                );
              } catch (err) {
                this.logger.error(`Failed auto-arrival for visit ${nextVisit!.id}`, err);
              }
            }
          }
        } else if (arrivable) {
          // Left the fence without a confirmed stop: a pass-by, not a visit.
          this.arrivalCandidates.delete(nextVisit!.id);
        }
      }
    }

    // 3b. Auto-departure from the stop the driver is parked at
    await this.checkDeparture(driverId, driverName, raw.latitude, raw.longitude, fixTimeMs);

    // 4. Build enriched position
    const enriched: EnrichedPosition = {
      time: raw.deviceTime || raw.fixTime || raw.serverTime || new Date().toISOString(),
      driverId,
      tenantId,
      driverName,
      deviceId: lookupKey,
      latitude: raw.latitude,
      longitude: raw.longitude,
      speed: raw.speed,
      heading: raw.course,
      altitude: raw.altitude,
      accuracy: raw.accuracy || null,
      routeId: activeRouteId,
      currentVisitId: currentVisit?.id || null,
      nextVisitId: nextVisit?.id || null,
      nextCustomerName,
      nextCustomerLat,
      nextCustomerLon,
      distanceToNextM,
      etaToNextSec,
      insideGeofence,
      geofenceCustomerId,
      visitAutoArrival,
    };

    // 5a. Buffer the TimescaleDB history write (flushed in batches, not per msg).
    this.bufferForTimescale(enriched);

    // 5b. Fan-out the remaining destinations in parallel (allSettled for resilience)
    const fanOutResults = await Promise.allSettled([
      this.updateRedisLatestPosition(driverId, tenantId, enriched),
      this.updateDriverPositionSnapshot(driverId, tenantId, enriched),
      this.publishEnrichedToKafka(enriched),
    ]);

    // Report fan-out failures with destination names
    const destinations = ['Redis', 'PostgreSQL', 'Kafka'];
    const failures = fanOutResults
      .map((r, i) => (r.status === 'rejected' ? destinations[i] : null))
      .filter(Boolean);

    if (failures.length > 0) {
      this.logger.error(
        `Fan-out partial failure for driver ${driverName} (${driverId}): ` +
          `${failures.join(', ')} failed out of ${destinations.length} destinations`,
      );
    }

    // 6. Update driver status to 'active' if offline
    await this.ensureDriverActive(driverId);
  }

  // ── Geofence auto-arrival confirmation ───────────────────

  /** GPS fix time in ms; falls back to the server clock when missing or implausible. */
  private resolveFixTimeMs(raw: RawGpsPosition): number {
    const now = Date.now();
    const parsed = Date.parse(raw.deviceTime || raw.fixTime || raw.serverTime || '');
    if (Number.isNaN(parsed) || Math.abs(now - parsed) > MAX_FIX_CLOCK_SKEW_MS) return now;
    return parsed;
  }

  /**
   * Feed one inside-the-fence fix for an arrivable visit. Returns the arrival
   * time (ms) once the stop is confirmed, otherwise null. The arrival is dated
   * at the moment the driver stopped (or entered the fence, for the dwell path),
   * not at the later fix that confirmed it.
   */
  private confirmArrival(visitId: string, speedKmh: number, fixTimeMs: number): number | null {
    let candidate = this.arrivalCandidates.get(visitId);
    if (!candidate || fixTimeMs < candidate.insideSinceMs) {
      candidate = { insideSinceMs: fixTimeMs, stoppedSinceMs: null };
      this.arrivalCandidates.set(visitId, candidate);
    }

    if (speedKmh <= ARRIVAL_MAX_SPEED_KMH) {
      candidate.stoppedSinceMs ??= fixTimeMs;
    } else {
      candidate.stoppedSinceMs = null;
    }

    let arrivedAtMs: number | null = null;
    if (
      candidate.stoppedSinceMs != null &&
      fixTimeMs - candidate.stoppedSinceMs >= ARRIVAL_MIN_STOP_S * 1000
    ) {
      arrivedAtMs = candidate.stoppedSinceMs;
    } else if (fixTimeMs - candidate.insideSinceMs >= ARRIVAL_MIN_DWELL_S * 1000) {
      arrivedAtMs = candidate.insideSinceMs;
    }

    if (arrivedAtMs != null) this.arrivalCandidates.delete(visitId);
    return arrivedAtMs;
  }

  // ── Geofence auto-departure ──────────────────────────────

  /**
   * Mark the driver's on-site visit (arrived, not yet departed) as departed once
   * they've clearly left its geofence. Best-effort: never fails the pipeline.
   */
  private async checkDeparture(
    driverId: string,
    driverName: string,
    latitude: number,
    longitude: number,
    fixTimeMs: number,
  ): Promise<void> {
    try {
      const onSite = await this.visitsService.getOnSiteVisitForDriver(driverId);
      if (!onSite) return;

      const customer = await this.customerCache.getById(onSite.customerId);
      if (!customer || customer.latitude == null || customer.longitude == null) return;

      const distanceM = haversineDistanceM(
        latitude,
        longitude,
        customer.latitude,
        customer.longitude,
      );
      if (distanceM <= customer.geofenceRadiusMeters + DEPARTURE_MARGIN_M) {
        this.departureStreaks.delete(onSite.id);
        return;
      }

      const prev = this.departureStreaks.get(onSite.id);
      const streak = {
        count: (prev?.count ?? 0) + 1,
        firstOutsideMs: prev?.firstOutsideMs ?? fixTimeMs,
      };
      if (streak.count < DEPARTURE_CONSECUTIVE_FIXES) {
        this.departureStreaks.set(onSite.id, streak);
        return;
      }

      // Dated at the first fix of the outside streak — when the driver actually
      // left — not at the fix that confirmed it.
      this.departureStreaks.delete(onSite.id);
      const autoArrivedAtMs = this.provisionalArrivals.get(onSite.id);
      this.provisionalArrivals.delete(onSite.id);
      if (
        autoArrivedAtMs != null &&
        onSite.status === 'arrived' &&
        streak.firstOutsideMs - autoArrivedAtMs < ARRIVAL_MIN_VISIT_S * 1000
      ) {
        // A brief stop nobody confirmed: a hold-up next to the customer, not a visit.
        if (await this.visitsService.withdrawArrival(onSite.id)) {
          this.logger.log(
            `Arrival withdrawn: driver ${driverName} only paused near ${customer.name} (visit ${onSite.id})`,
          );
          return;
        }
      }
      await this.visitsService.markDeparted(onSite.id, new Date(streak.firstOutsideMs));
      this.logger.log(
        `Auto-departure: driver ${driverName} left ${customer.name} (visit ${onSite.id})`,
      );
    } catch (err) {
      this.logger.error(`Auto-departure check failed for driver ${driverId}`, err);
    }
  }

  // ── Redis latest position ────────────────────────────────

  private async updateRedisLatestPosition(
    driverId: string,
    tenantId: string,
    enriched: EnrichedPosition,
  ): Promise<void> {
    try {
      // Store as JSON for quick full-position lookup
      await this.redis.setJson(
        `${REDIS_DRIVER_POS_PREFIX}${driverId}`,
        enriched,
        REDIS_LATEST_POS_TTL,
      );

      // Update GeoHash for proximity queries
      await this.redis.geoadd(
        `${REDIS_GEO_KEY}:${tenantId}`,
        enriched.longitude,
        enriched.latitude,
        driverId,
      );

      // Track active drivers per tenant (score = last-seen ms) so the gateway
      // lists them with a scoped ZRANGEBYSCORE instead of a blocking KEYS scan.
      await this.redis.zadd(
        `${REDIS_ACTIVE_SET_PREFIX}${tenantId}`,
        Date.now(),
        driverId,
      );
    } catch (err) {
      this.logger.error(`Failed to update Redis position for ${driverId}`, err);
    }
  }

  // ── Local PG driver_positions snapshot ────────────────────

  private async updateDriverPositionSnapshot(
    driverId: string,
    tenantId: string,
    enriched: EnrichedPosition,
  ): Promise<void> {
    await this.driverPosRepo.upsert(
      {
        driverId,
        tenantId,
        latitude: enriched.latitude,
        longitude: enriched.longitude,
        speed: enriched.speed,
        heading: enriched.heading,
        altitude: enriched.altitude,
        accuracy: enriched.accuracy,
        currentRouteId: enriched.routeId,
        currentVisitId: enriched.currentVisitId,
        nextVisitId: enriched.nextVisitId,
        distanceToNextM: enriched.distanceToNextM,
        etaToNextSec: enriched.etaToNextSec,
        updatedAt: new Date(),
      },
      ['driverId'],
    );
  }

  // ── TimescaleDB historical write ─────────────────────────

  private toTimescaleRow(enriched: EnrichedPosition): EnrichedPositionRow {
    return {
      time: new Date(enriched.time),
      driverId: enriched.driverId,
      tenantId: enriched.tenantId,
      latitude: enriched.latitude,
      longitude: enriched.longitude,
      speed: enriched.speed,
      heading: enriched.heading,
      altitude: enriched.altitude,
      accuracy: enriched.accuracy,
      routeId: enriched.routeId,
      visitId: enriched.currentVisitId || enriched.nextVisitId,
      customerName: enriched.nextCustomerName,
      distanceToNextM: enriched.distanceToNextM,
      etaToNextSec: enriched.etaToNextSec,
    };
  }

  /** Push a row to the batch buffer; flush early when it gets large. */
  private bufferForTimescale(enriched: EnrichedPosition): void {
    this.timescaleBuffer.push(this.toTimescaleRow(enriched));
    if (this.timescaleBuffer.length >= TIMESCALE_FLUSH_THRESHOLD) {
      void this.flushTimescale();
    }
  }

  /** Write and clear the buffered rows in one transaction. */
  private async flushTimescale(): Promise<void> {
    if (this.timescaleBuffer.length === 0) return;
    const batch = this.timescaleBuffer;
    this.timescaleBuffer = [];
    try {
      await this.timescale.insertEnrichedPositionBatch(batch);
    } catch (err) {
      this.logger.error(
        `TimescaleDB batch flush failed (${batch.length} rows dropped)`,
        err,
      );
    }
  }

  // ── Kafka enriched topic ──────────────────────────────────

  private async publishEnrichedToKafka(enriched: EnrichedPosition): Promise<void> {
    await this.kafkaProducer.produce('gps.positions.enriched', {
      key: enriched.driverId,
      value: JSON.stringify(enriched),
      headers: { tenantId: enriched.tenantId },
    });
  }

  // ── Driver status management ─────────────────────────────

  private async ensureDriverActive(driverId: string): Promise<void> {
    // Skip the write once we've marked this driver active this process; the set
    // is periodically cleared so external status changes re-assert.
    if (this.activeDrivers.has(driverId)) return;
    try {
      await this.driverRepo.update(driverId, { status: 'active' });
      this.activeDrivers.add(driverId);
    } catch {
      // Non-critical
    }
  }
}
