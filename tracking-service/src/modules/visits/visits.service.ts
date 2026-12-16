import { ConfigService } from '@nestjs/config';
import { localDate } from '../../common/utils/local-date';
import { Injectable, NotFoundException, BadRequestException, Logger, Inject, forwardRef } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, FindOptionsWhere } from 'typeorm';
import { PlannedVisit } from './entities/planned-visit.entity';
import { CreateVisitDto, UpdateVisitStatusDto } from './dto/visit.dto';
import { RoutesService } from '../routes/routes.service';
import { KafkaProducerService } from '../kafka/kafka-producer.service';
import { OrdersService } from '../orders/orders.service';
import { TimescaleService } from '../timescale/timescale.service';

@Injectable()
export class VisitsService {
  private readonly logger = new Logger(VisitsService.name);

  constructor(
    @InjectRepository(PlannedVisit, 'cacheDb')
    private readonly visitRepo: Repository<PlannedVisit>,
    @Inject(forwardRef(() => RoutesService))
    private readonly routesService: RoutesService,
    private readonly kafkaProducer: KafkaProducerService,
    private readonly ordersService: OrdersService,
    private readonly timescale: TimescaleService,
    private readonly config: ConfigService,
  ) {}

  /** Today in the deployment timezone — see localDate(). */
  private today(): string {
    return localDate(this.config.get<string>('defaultTz') ?? 'America/La_Paz');
  }

  async create(dto: CreateVisitDto): Promise<PlannedVisit> {
    const visit = this.visitRepo.create({
      tenantId: dto.tenantId,
      routeId: dto.routeId,
      driverId: dto.driverId,
      customerId: dto.customerId,
      orderId: dto.orderId ?? null,
      sequenceNumber: dto.sequenceNumber,
      visitType: dto.visitType || 'delivery',
      scheduledDate: dto.scheduledDate,
      timeWindowStart: dto.timeWindowStart || null,
      timeWindowEnd: dto.timeWindowEnd || null,
      notes: dto.notes || null,
      status: 'pending',
    });
    const saved = await this.visitRepo.save(visit);
    await this.routesService.incrementTotalStops(dto.routeId);
    this.logger.log(`Visit created: ${saved.id} (route=${dto.routeId}, seq=${dto.sequenceNumber})`);
    return saved;
  }

  async findById(id: string, tenantId?: string): Promise<PlannedVisit> {
    const where: FindOptionsWhere<PlannedVisit> = tenantId ? { id, tenantId } : { id };
    const visit = await this.visitRepo.findOne({ where });
    if (!visit) throw new NotFoundException({ errorCode: 'visits.notFound', args: { id } });
    return visit;
  }

  async findByRoute(routeId: string, tenantId?: string): Promise<PlannedVisit[]> {
    const where: FindOptionsWhere<PlannedVisit> = tenantId
      ? { routeId, tenantId }
      : { routeId };
    return this.visitRepo.find({
      where,
      order: { sequenceNumber: 'ASC' },
    });
  }

  async findByDriver(driverId: string, date?: string): Promise<PlannedVisit[]> {
    const qb = this.visitRepo
      .createQueryBuilder('v')
      .where('v.driver_id = :driverId', { driverId })
      .orderBy('v.sequence_number', 'ASC');
    if (date) {
      qb.andWhere('v.scheduled_date = :date', { date });
    }
    return qb.getMany();
  }

  /**
   * Get the next pending visit for a driver on an active route
   */
  async getNextVisitForDriver(driverId: string): Promise<PlannedVisit | null> {
    // Only today/future visits — otherwise a stale unfinished visit from a past
    // day permanently hijacks the driver's ETA/geofence/auto-arrival context.
    const today = this.today();
    return this.visitRepo
      .createQueryBuilder('v')
      .where('v.driver_id = :driverId', { driverId })
      .andWhere('v.status IN (:...statuses)', { statuses: ['pending', 'en_route'] })
      .andWhere('v.scheduled_date >= :today', { today })
      .orderBy('v.sequence_number', 'ASC')
      .getOne();
  }

  /**
   * Get current in-progress visit for a driver
   */
  async getCurrentVisitForDriver(driverId: string): Promise<PlannedVisit | null> {
    return this.visitRepo.findOne({
      where: { driverId, status: 'in_progress' },
    });
  }

  /**
   * The visit the driver is currently parked at: arrived (auto or manual) but
   * not yet departed. Includes 'completed' because a driver usually completes
   * the stop before driving off — departure is still pending then.
   */
  async getOnSiteVisitForDriver(driverId: string): Promise<PlannedVisit | null> {
    const today = this.today();
    return this.visitRepo
      .createQueryBuilder('v')
      .where('v.driver_id = :driverId', { driverId })
      .andWhere('v.status IN (:...statuses)', {
        statuses: ['arrived', 'in_progress', 'completed'],
      })
      .andWhere('v.arrived_at IS NOT NULL')
      .andWhere('v.departed_at IS NULL')
      .andWhere('v.scheduled_date >= :today', { today })
      .orderBy('v.arrived_at', 'DESC')
      .getOne();
  }

  /**
   * Update visit status with lifecycle management
   */
  async updateStatus(
    id: string,
    dto: UpdateVisitStatusDto,
    tenantId?: string,
    idempotencyKey?: string,
    occurredAt?: Date,
  ): Promise<PlannedVisit> {
    const visit = await this.findById(id, tenantId);

    // Natural idempotency: the visit's own status IS the dedup key. The driver
    // app's offline outbox resends commands after a dropped response, so a
    // redundant transition into the status the visit is already in must be a
    // pure no-op — no timestamp overwrite, no duplicate Kafka event, no double
    // history row. (Also makes repeated geofence auto-arrival harmless.)
    if (visit.status === dto.status) {
      this.logger.log(
        `Visit ${id} already '${dto.status}' — idempotent no-op` +
          (idempotencyKey ? ` (key=${idempotencyKey})` : ''),
      );
      return visit;
    }

    const previousStatus = visit.status;
    visit.status = dto.status;
    if (dto.notes) visit.notes = dto.notes;
    // Geofence transitions pass the GPS fix time the event really happened at
    // (detection lags it by the confirmation window); manual ones use the clock.
    const now = occurredAt ?? new Date();

    switch (dto.status) {
      case 'arrived': {
        visit.arrivedAt = now;
        // The true departure during a GPS gap is unknown; use this arrival as its upper bound.
        const closed = await this.visitRepo
          .createQueryBuilder()
          .update(PlannedVisit)
          .set({ departedAt: now })
          .where('tenant_id = :tenantId', { tenantId: visit.tenantId })
          .andWhere('driver_id = :driverId', { driverId: visit.driverId })
          .andWhere('id <> :id', { id: visit.id })
          .andWhere('status IN (:...statuses)', {
            statuses: ['arrived', 'in_progress', 'completed'],
          })
          .andWhere('arrived_at IS NOT NULL')
          .andWhere('departed_at IS NULL')
          .execute();
        if (closed.affected) {
          this.logger.log(`Closed ${closed.affected} missed departure(s) on arrival at visit ${id}`);
        }
        break;
      }
      case 'completed':
        visit.completedAt = now;
        break;
      case 'skipped':
      case 'failed':
        visit.departedAt = now;
        break;
    }

    const saved = await this.visitRepo.save(visit);
    const becameTerminal =
      previousStatus !== saved.status &&
      (saved.status === 'completed' || saved.status === 'skipped' || saved.status === 'failed');

    // Recompute the route's completed-stop count atomically from the visits
    // table on any status change (avoids the count-then-write +1 race, and also
    // decrements when a visit leaves 'completed').
    if (previousStatus !== saved.status) {
      await this.routesService.recountCompletedStops(saved.routeId);
    }

    // Record terminal visits to history once, on the transition into a terminal
    // state — re-completing must not create a duplicate history row. Without
    // this, real completed/skipped/failed visits never reach visit_completions
    // and the history/reports views show only seeded demo data.
    if (becameTerminal) {
      await this.recordVisitCompletion(saved);
    }

    // Publish visit event to Kafka
    await this.publishVisitEvent(saved, previousStatus);

    // If this completed visit fulfills an order, flip the order's status. The
    // write path follows the tenant's mode (standalone → direct PG; integrated →
    // commands.orders → MySQL → CDC). order_id presence is the gate.
    if (saved.status === 'completed' && saved.orderId != null) {
      await this.completeOrderForVisit(saved);
    }

    // Advance the parent route's status from this visit's progress
    // (covers both manual updates and geofence auto-arrival).
    await this.routesService.syncStatusFromVisits(saved.routeId);

    this.logger.log(`Visit ${id} status: ${previousStatus} → ${dto.status}`);
    return saved;
  }

  /**
   * Auto-arrival: called by enrichment service when driver enters customer geofence
   */
  async markArrived(id: string, arrivedAt?: Date): Promise<PlannedVisit> {
    return this.updateStatus(id, { status: 'arrived' }, undefined, undefined, arrivedAt);
  }

  /**
   * Delete a pending visit. Only allowed for visits with status 'pending'.
   */
  async delete(id: string, tenantId?: string): Promise<void> {
    const visit = await this.findById(id, tenantId);
    if (visit.status !== 'pending') {
      throw new BadRequestException({
        errorCode: 'visits.cannotDeleteInStatus',
        args: { status: visit.status },
      });
    }
    await this.visitRepo.remove(visit);
    await this.routesService.decrementTotalStops(visit.routeId);
    this.logger.log(`Visit deleted: ${id} (route=${visit.routeId})`);
  }

  /**
   * Undo a geofence auto-arrival that turned out to be a brief hold-up near the
   * customer. Only a visit still in plain 'arrived' qualifies — once the driver
   * or a dispatcher has moved it on, the arrival stands. Returns whether it was
   * withdrawn.
   */
  async withdrawArrival(id: string): Promise<boolean> {
    const visit = await this.findById(id);
    if (visit.status !== 'arrived' || visit.departedAt) return false;

    visit.status = 'pending';
    visit.arrivedAt = null;
    const saved = await this.visitRepo.save(visit);
    await this.publishVisitEvent(saved, 'arrived');
    await this.routesService.syncStatusFromVisits(saved.routeId);
    this.logger.log(`Visit ${id} arrival withdrawn: arrived → pending`);
    return true;
  }

  /**
   * Auto-departure: called when driver leaves customer geofence
   */
  async markDeparted(id: string, departedAt?: Date): Promise<void> {
    const visit = await this.findById(id);
    const onSite = ['arrived', 'in_progress', 'completed'].includes(visit.status);
    if (onSite && visit.arrivedAt && !visit.departedAt) {
      // Never before the arrival (out-of-order or skewed fix timestamps).
      const at = departedAt ?? new Date();
      visit.departedAt = at < visit.arrivedAt ? visit.arrivedAt : at;
      await this.visitRepo.save(visit);
      this.logger.log(`Visit ${id} departed (status=${visit.status})`);
    }
  }

  /**
   * Mark the visit's order completed. Delegates to OrdersService, which routes by
   * tenant mode: standalone updates orders_cache directly; integrated emits a
   * narrow status-only command (commands.orders → MySQL → CDC → orders_cache).
   * We assert delivery completion only — never ERP-owned fields (amount, lines).
   */
  private async completeOrderForVisit(visit: PlannedVisit): Promise<void> {
    if (visit.orderId == null) return;
    try {
      await this.ordersService.setOrderStatus(visit.tenantId, visit.orderId, 'completed', {
        completedAt: visit.completedAt,
        driverId: visit.driverId,
        visitId: visit.id,
      });
      this.logger.log(
        `Order ${visit.orderId} marked completed (visit=${visit.id}, tenant=${visit.tenantId})`,
      );
    } catch (error) {
      this.logger.error(
        `Failed to complete order=${visit.orderId} for visit=${visit.id}`,
        error,
      );
    }
  }

  /**
   * Write a terminal visit to the TimescaleDB history (best-effort). Drives
   * /api/history/visits and the reports built on it.
   */
  private async recordVisitCompletion(visit: PlannedVisit): Promise<void> {
    try {
      const completion = visit.completedAt ?? visit.departedAt ?? new Date();
      const durationSec =
        visit.arrivedAt && visit.completedAt
          ? Math.max(
              0,
              Math.round((visit.completedAt.getTime() - visit.arrivedAt.getTime()) / 1000),
            )
          : null;
      let onTime = true;
      if (visit.timeWindowEnd) {
        const windowEnd = new Date(`${visit.scheduledDate}T${visit.timeWindowEnd}`);
        if (!isNaN(windowEnd.getTime())) {
          onTime = completion.getTime() <= windowEnd.getTime();
        }
      }
      await this.timescale.insertVisitCompletion({
        time: completion,
        visitId: visit.id,
        tenantId: visit.tenantId,
        driverId: visit.driverId,
        customerId: visit.customerId,
        routeId: visit.routeId,
        visitType: visit.visitType,
        status: visit.status,
        arrivedAt: visit.arrivedAt,
        completedAt: visit.completedAt,
        durationSec,
        onTime,
      });
    } catch (err) {
      this.logger.error(`Failed to record visit completion for ${visit.id}`, err);
    }
  }

  private async publishVisitEvent(visit: PlannedVisit, previousStatus: string): Promise<void> {
    try {
      await this.kafkaProducer.produce('visits.events', {
        key: visit.id,
        value: JSON.stringify({
          visitId: visit.id,
          routeId: visit.routeId,
          driverId: visit.driverId,
          customerId: visit.customerId,
          tenantId: visit.tenantId,
          previousStatus,
          currentStatus: visit.status,
          visitType: visit.visitType,
          arrivedAt: visit.arrivedAt,
          completedAt: visit.completedAt,
          timestamp: new Date().toISOString(),
        }),
        headers: { tenantId: visit.tenantId },
      });
    } catch (error) {
      this.logger.error(`Failed to publish visit event for ${visit.id}`, error);
    }
  }
}
