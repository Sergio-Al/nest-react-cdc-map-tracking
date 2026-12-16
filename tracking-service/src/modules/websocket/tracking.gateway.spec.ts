import { TrackingGateway } from './tracking.gateway';
import { WS_EVENTS } from './ws.types';

type Role = 'admin' | 'dispatcher' | 'driver';

function makeUser(role: Role, driverId: string | null = null) {
  return { id: `user-${role}`, email: `${role}@t1.test`, tenantId: 'tenant-1', role, driverId };
}

function makeClient(data: Record<string, unknown> = {}) {
  return {
    id: 'socket-1',
    handshake: { auth: { token: 'jwt' }, headers: {} },
    data,
    join: jest.fn(),
    leave: jest.fn(),
    emit: jest.fn(),
    disconnect: jest.fn(),
  };
}

describe('TrackingGateway', () => {
  let gateway: TrackingGateway;
  let authService: { validateUser: jest.Mock };
  let redisService: { zrangebyscore: jest.Mock; zremrangebyscore: jest.Mock };
  let driverRepo: { findOne: jest.Mock };
  let routeRepo: { findOne: jest.Mock };

  beforeEach(() => {
    authService = { validateUser: jest.fn() };
    redisService = {
      zrangebyscore: jest.fn().mockResolvedValue(['drv-1', 'drv-2']),
      zremrangebyscore: jest.fn().mockResolvedValue(0),
    };
    driverRepo = { findOne: jest.fn() };
    routeRepo = { findOne: jest.fn() };
    gateway = new TrackingGateway(
      redisService as any,
      { verify: jest.fn().mockReturnValue({ sub: 'user-1' }) } as any,
      authService as any,
      driverRepo as any,
      routeRepo as any,
    );
  });

  describe('rooms joined on connection', () => {
    it('puts a driver in their own driver room and not in the tenant room', async () => {
      authService.validateUser.mockResolvedValue(makeUser('driver', 'drv-1'));
      const client = makeClient();

      await gateway.handleConnection(client as any);

      expect(client.join).toHaveBeenCalledTimes(1);
      expect(client.join).toHaveBeenCalledWith('driver:drv-1');
    });

    it('puts a dispatcher in the tenant room', async () => {
      authService.validateUser.mockResolvedValue(makeUser('dispatcher'));
      const client = makeClient();

      await gateway.handleConnection(client as any);

      expect(client.join).toHaveBeenCalledTimes(1);
      expect(client.join).toHaveBeenCalledWith('tenant:tenant-1');
    });

    it('puts an admin in the tenant room and the admin room', async () => {
      authService.validateUser.mockResolvedValue(makeUser('admin'));
      const client = makeClient();

      await gateway.handleConnection(client as any);

      expect(client.join).toHaveBeenCalledWith('tenant:tenant-1');
      expect(client.join).toHaveBeenCalledWith('role:admin');
    });
  });

  describe('join requests from a driver', () => {
    const driver = { userId: 'user-driver', tenantId: 'tenant-1', role: 'driver', driverId: 'drv-1' };

    it('refuses the tenant room', () => {
      const client = makeClient({ user: driver });

      gateway.handleJoinTenant(client as any, { tenantId: 'tenant-1' });

      expect(client.join).not.toHaveBeenCalled();
      expect(client.emit).toHaveBeenCalledWith('error', { message: 'Unauthorized tenant access' });
    });

    it("refuses another driver's room", async () => {
      const client = makeClient({ user: driver });

      await gateway.handleJoinDriver(client as any, { driverId: 'drv-2' });

      expect(client.join).not.toHaveBeenCalled();
    });

    it("refuses a route assigned to another driver", async () => {
      routeRepo.findOne.mockResolvedValue({ id: 'route-9', tenantId: 'tenant-1', driverId: 'drv-2' });
      const client = makeClient({ user: driver });

      await gateway.handleJoinRoute(client as any, { routeId: 'route-9' });

      expect(client.join).not.toHaveBeenCalled();
      expect(client.emit).toHaveBeenCalledWith('error', { message: 'Unauthorized route access' });
    });

    it('accepts their own route', async () => {
      routeRepo.findOne.mockResolvedValue({ id: 'route-1', tenantId: 'tenant-1', driverId: 'drv-1' });
      const client = makeClient({ user: driver });

      await gateway.handleJoinRoute(client as any, { routeId: 'route-1' });

      expect(client.join).toHaveBeenCalledWith('route:route-1');
    });

    it('lists only themselves among the active drivers', async () => {
      const client = makeClient({ user: driver });

      const res = await gateway.handleGetActiveDrivers(client as any);

      expect(res).toEqual({ drivers: ['drv-1'], count: 1 });
    });
  });

  describe('join requests from a dispatcher', () => {
    const dispatcher = { userId: 'user-d', tenantId: 'tenant-1', role: 'dispatcher', driverId: null };

    it('accepts their own tenant room and refuses another tenant', () => {
      const client = makeClient({ user: dispatcher });

      gateway.handleJoinTenant(client as any, { tenantId: 'tenant-1' });
      gateway.handleJoinTenant(client as any, { tenantId: 'tenant-2' });

      expect(client.join).toHaveBeenCalledTimes(1);
      expect(client.join).toHaveBeenCalledWith('tenant:tenant-1');
    });

    it('accepts any route of the tenant and sees every active driver', async () => {
      routeRepo.findOne.mockResolvedValue({ id: 'route-9', tenantId: 'tenant-1', driverId: 'drv-2' });
      const client = makeClient({ user: dispatcher });

      await gateway.handleJoinRoute(client as any, { routeId: 'route-9' });
      const res = await gateway.handleGetActiveDrivers(client as any);

      expect(client.join).toHaveBeenCalledWith('route:route-9');
      expect(res.count).toBe(2);
    });
  });

  describe('broadcasts', () => {
    it("sends a position to the tenant, the driver's own room and the route, never to other drivers", () => {
      const emit = jest.fn();
      const to = jest.fn().mockReturnValue({ emit });
      gateway.server = { to } as any;

      gateway.broadcastPosition({ tenantId: 'tenant-1', driverId: 'drv-2', routeId: 'route-9' } as any);

      expect(to.mock.calls.map((c) => c[0])).toEqual(['tenant:tenant-1', 'driver:drv-2', 'route:route-9']);
      expect(emit).toHaveBeenCalledWith(WS_EVENTS.POSITION_UPDATE, expect.anything());
    });
  });
});
