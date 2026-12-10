import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  ForbiddenException,
  NotFoundException,
  UnauthorizedException,
  ValidationPipe,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PassportModule } from '@nestjs/passport';
import { JwtModule, JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import { PlaybackTicketScope } from '@prisma/client';
import request from 'supertest';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { PassThrough } from 'stream';
import { PrismaService } from '../prisma/prisma.service.js';
import { JwtStrategy } from '../auth/jwt.strategy.js';
import {
  CallsService,
  DOWNLOAD_TICKET_MAX_REQUESTS,
  PLAYBACK_TICKET_TTL_SECONDS,
  STREAM_TICKET_MAX_REQUESTS,
} from './calls.service.js';
import { CallsController } from './calls.controller.js';
import {
  BearerOnlyJwtGuard,
  RecordingAccessGuard,
} from './recording-access.guard.js';

function sha256(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function createMockContext(opts: {
  headers?: Record<string, any>;
  query?: Record<string, any>;
  params?: Record<string, any>;
  handler?: Function;
}) {
  const req: any = {
    headers: opts.headers ?? {},
    query: opts.query ?? {},
    params: opts.params ?? {},
  };
  return {
    req,
    context: {
      switchToHttp: () => ({
        getRequest: () => req,
      }),
      getHandler: () => opts.handler ?? (() => {}),
      getClass: () => CallsController,
    } as any,
  };
}

describe('Call Recording Playback Ticket Security & Streaming Suite', () => {
  let tempRoot: string;
  let tenantDir: string;
  let audioFilePath: string;
  let ticketRows: any[];
  let callSessions: any[];
  let users: any[];
  let assignedCustomersByAgent: Map<string, string[]>;
  let mockPrisma: any;
  let callsService: CallsService;
  let callsController: CallsController;
  let cwdSpy: ReturnType<typeof vi.spyOn>;

  const tenantA = 'tenant_a';
  const tenantB = 'tenant_b';
  const adminUserA = { userId: 'usr_admin_a', tenantId: tenantA, role: 'ADMIN' };
  const managerUserA = { userId: 'usr_mgr_a', tenantId: tenantA, role: 'MANAGER' };
  const assignedAgentA = { userId: 'usr_agent_assigned', tenantId: tenantA, role: 'AGENT' };
  const unassignedAgentA = { userId: 'usr_agent_other', tenantId: tenantA, role: 'AGENT' };
  const adminUserB = { userId: 'usr_admin_b', tenantId: tenantB, role: 'ADMIN' };

  const callIdA = 'call_local_a';
  const callExternalA = 'call_external_a';
  const callIdB = 'call_local_b';

  beforeEach(async () => {
    tempRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'mcf-rec-test-'));
    tenantDir = path.join(tempRoot, 'uploads', 'recordings', tenantA);
    await fs.promises.mkdir(tenantDir, { recursive: true });
    audioFilePath = path.join(tenantDir, `${callIdA}.webm`);
    // 128 predictable bytes for Range assertions
    await fs.promises.writeFile(
      audioFilePath,
      Buffer.from(Array.from({ length: 128 }, (_, i) => i)),
    );

    cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(tempRoot);

    ticketRows = [];
    users = [
      { id: adminUserA.userId, tenantId: tenantA, role: 'ADMIN', isActive: true, tokensValidAfter: null },
      { id: managerUserA.userId, tenantId: tenantA, role: 'MANAGER', isActive: true, tokensValidAfter: null },
      { id: assignedAgentA.userId, tenantId: tenantA, role: 'AGENT', isActive: true, tokensValidAfter: null },
      { id: unassignedAgentA.userId, tenantId: tenantA, role: 'AGENT', isActive: true, tokensValidAfter: null },
      { id: adminUserB.userId, tenantId: tenantB, role: 'ADMIN', isActive: true, tokensValidAfter: null },
    ];

    callSessions = [
      {
        id: callIdA,
        tenantId: tenantA,
        customerId: 'cust_a1',
        userId: assignedAgentA.userId,
        recordingStatus: 'AVAILABLE',
        recordingUrl: `/api/calls/${callIdA}/recording/stream`,
        customer: { name: 'Acme Corp' },
      },
      {
        id: callExternalA,
        tenantId: tenantA,
        customerId: 'cust_a1',
        userId: assignedAgentA.userId,
        recordingStatus: 'AVAILABLE',
        recordingUrl: 'https://cdn.example-storage.test/recordings/external-call.webm?X-Amz-Signature=sig999',
        customer: { name: 'Acme Corp' },
      },
      {
        id: callIdB,
        tenantId: tenantB,
        customerId: 'cust_b1',
        userId: adminUserB.userId,
        recordingStatus: 'AVAILABLE',
        recordingUrl: `/api/calls/${callIdB}/recording/stream`,
        customer: { name: 'Beta LLC' },
      },
    ];

    assignedCustomersByAgent = new Map<string, string[]>([
      [assignedAgentA.userId, ['cust_a1']],
      [unassignedAgentA.userId, ['cust_a2']],
    ]);

    mockPrisma = {
      callSession: {
        findFirst: vi.fn(async ({ where }: any) => {
          return (
            callSessions.find((c) => {
              if (where.id && c.id !== where.id) return false;
              if (where.tenantId && c.tenantId !== where.tenantId) return false;
              return true;
            }) ?? null
          );
        }),
      },
      collectionCase: {
        findMany: vi.fn(async ({ where }: any) => {
          const allowed = assignedCustomersByAgent.get(where.assignedTo) ?? [];
          return allowed.map((customerId) => ({ customerId }));
        }),
      },
      user: {
        findUnique: vi.fn(async ({ where }: any) => {
          return users.find((u) => u.id === where.id) ?? null;
        }),
      },
      followUpTask: {
        findMany: vi.fn().mockResolvedValue([]),
      },
      recordingPlaybackTicket: {
        create: vi.fn(async ({ data }: any) => {
          const row = {
            id: `tkt_${ticketRows.length + 1}`,
            requestCount: 0,
            revokedAt: null,
            lastUsedAt: null,
            createdAt: new Date(),
            ...data,
          };
          ticketRows.push(row);
          return row;
        }),
        findUnique: vi.fn(async ({ where, include }: any) => {
          const row = ticketRows.find((t) => t.ticketHash === where.ticketHash);
          if (!row) return null;
          if (include?.user) {
            const u = users.find((usr) => usr.id === row.userId) ?? null;
            return { ...row, user: u };
          }
          return row;
        }),
        updateMany: vi.fn(async ({ where, data }: any) => {
          // Simulates PostgreSQL row-level UPDATE locking & atomic predicate check
          const row = ticketRows.find((t) => {
            if (where.id && t.id !== where.id) return false;
            if (where.callSessionId && t.callSessionId !== where.callSessionId) return false;
            if (where.tenantId && t.tenantId !== where.tenantId) return false;
            if (where.scope && t.scope !== where.scope) return false;
            if (where.revokedAt === null && t.revokedAt !== null) return false;
            if (where.expiresAt?.gt && !(t.expiresAt.getTime() > where.expiresAt.gt.getTime())) {
              return false;
            }
            if (where.requestCount?.lt !== undefined && !(t.requestCount < where.requestCount.lt)) {
              return false;
            }
            return true;
          });
          if (!row) return { count: 0 };
          if (data.requestCount?.increment) {
            row.requestCount += data.requestCount.increment;
          }
          if (data.lastUsedAt) {
            row.lastUsedAt = data.lastUsedAt;
          }
          return { count: 1 };
        }),
        deleteMany: vi.fn(async ({ where }: any) => {
          const before = ticketRows.length;
          ticketRows = ticketRows.filter((t) => !(t.expiresAt.getTime() < where.expiresAt.lt.getTime()));
          return { count: before - ticketRows.length };
        }),
      },
    };

    const mockRecorder: any = { isConfigured: false, getRecording: vi.fn() };
    callsService = new CallsService(mockPrisma, mockRecorder);
    callsController = new CallsController(callsService);
  });

  afterEach(async () => {
    cwdSpy.mockRestore();
    await fs.promises.rm(tempRoot, { recursive: true, force: true });
  });

  it('issues 256-bit opaque tickets, stores only SHA-256 hashes, and binds to tenant, call, user, scope, and 60s TTL', async () => {
    const beforeMs = Date.now();
    const issued = await callsService.issuePlaybackTicket(callIdA, adminUserA, PlaybackTicketScope.STREAM);

    expect(issued.isExternal).toBe(false);
    expect(issued.scope).toBe(PlaybackTicketScope.STREAM);
    expect(issued.expiresInSeconds).toBe(PLAYBACK_TICKET_TTL_SECONDS);
    expect(issued.maxRequests).toBe(STREAM_TICKET_MAX_REQUESTS);
    expect(issued.ticket).toBeTruthy();
    expect(issued.ticket!.length).toBeGreaterThanOrEqual(40);
    // Must not resemble a JWT
    expect(issued.ticket!.split('.').length).toBe(1);
    expect(issued.streamUrl).toContain(`/api/calls/${callIdA}/recording/stream?ticket=`);
    expect(issued.streamUrl).not.toContain('token=');

    expect(ticketRows).toHaveLength(1);
    const stored = ticketRows[0];
    expect(stored.ticketHash).toBe(sha256(issued.ticket!));
    expect(stored.ticketHash).not.toBe(issued.ticket);
    expect(stored.tenantId).toBe(tenantA);
    expect(stored.callSessionId).toBe(callIdA);
    expect(stored.userId).toBe(adminUserA.userId);
    expect(stored.scope).toBe(PlaybackTicketScope.STREAM);

    const ttlMs = stored.expiresAt.getTime() - beforeMs;
    expect(ttlMs).toBeGreaterThanOrEqual(58_000);
    expect(ttlMs).toBeLessThanOrEqual(62_000);
  });

  it('enforces tenant isolation and AGENT assignment both at ticket issuance and ticket validation', async () => {
    await expect(
      callsService.issuePlaybackTicket(callIdA, adminUserB, PlaybackTicketScope.STREAM),
    ).rejects.toThrow(NotFoundException);

    await expect(
      callsService.issuePlaybackTicket(callIdA, unassignedAgentA, PlaybackTicketScope.STREAM),
    ).rejects.toThrow(ForbiddenException);

    // ADMIN, MANAGER, and assigned AGENT can all issue tickets
    const mgrTicket = await callsService.issuePlaybackTicket(callIdA, managerUserA, PlaybackTicketScope.STREAM);
    expect(mgrTicket.ticket).toBeTruthy();

    const agentTicket = await callsService.issuePlaybackTicket(callIdA, assignedAgentA, PlaybackTicketScope.STREAM);
    expect(agentTicket.ticket).toBeTruthy();

    // Ticket succeeds while agent remains assigned
    await expect(
      callsService.validatePlaybackTicket(callIdA, agentTicket.ticket!, PlaybackTicketScope.STREAM),
    ).resolves.toMatchObject({ userId: assignedAgentA.userId, tenantId: tenantA, role: 'AGENT' });

    // Unassign the agent after issuance -> existing unexpired ticket must be rejected
    assignedCustomersByAgent.set(assignedAgentA.userId, ['cust_other']);
    await expect(
      callsService.validatePlaybackTicket(callIdA, agentTicket.ticket!, PlaybackTicketScope.STREAM),
    ).rejects.toThrow(ForbiddenException);
  });

  it('rejects expired tickets, revoked tickets, inactive users, and tokensValidAfter rotations', async () => {
    const issued = await callsService.issuePlaybackTicket(callIdA, adminUserA, PlaybackTicketScope.STREAM);

    // Expired ticket
    ticketRows[0].expiresAt = new Date(Date.now() - 1_000);
    await expect(
      callsService.validatePlaybackTicket(callIdA, issued.ticket!, PlaybackTicketScope.STREAM),
    ).rejects.toThrow(UnauthorizedException);

    // Restored expiry, explicitly revoked ticket
    ticketRows[0].expiresAt = new Date(Date.now() + 60_000);
    ticketRows[0].revokedAt = new Date();
    await expect(
      callsService.validatePlaybackTicket(callIdA, issued.ticket!, PlaybackTicketScope.STREAM),
    ).rejects.toThrow(UnauthorizedException);

    // User deactivated after ticket issuance
    ticketRows[0].revokedAt = null;
    users[0].isActive = false;
    await expect(
      callsService.validatePlaybackTicket(callIdA, issued.ticket!, PlaybackTicketScope.STREAM),
    ).rejects.toThrow(UnauthorizedException);

    // Password change / logout-all updates tokensValidAfter after ticket creation
    users[0].isActive = true;
    users[0].tokensValidAfter = new Date(ticketRows[0].createdAt.getTime() + 1_000);
    await expect(
      callsService.validatePlaybackTicket(callIdA, issued.ticket!, PlaybackTicketScope.STREAM),
    ).rejects.toThrow(UnauthorizedException);
  });

  it('rejects wrong callSessionId, wrong scope, malformed tickets, and JWT-shaped strings', async () => {
    const streamIssued = await callsService.issuePlaybackTicket(
      callIdA,
      adminUserA,
      PlaybackTicketScope.STREAM,
    );

    await expect(
      callsService.validatePlaybackTicket(callIdB, streamIssued.ticket!, PlaybackTicketScope.STREAM),
    ).rejects.toThrow(ForbiddenException);

    await expect(
      callsService.validatePlaybackTicket(callIdA, streamIssued.ticket!, PlaybackTicketScope.DOWNLOAD),
    ).rejects.toThrow(ForbiddenException);

    await expect(
      callsService.validatePlaybackTicket(callIdA, 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1MSJ9.sig', PlaybackTicketScope.STREAM),
    ).rejects.toThrow(UnauthorizedException);

    await expect(
      callsService.validatePlaybackTicket(callIdA, 'abc.def.ghi', PlaybackTicketScope.STREAM),
    ).rejects.toThrow(UnauthorizedException);

    await expect(
      callsService.validatePlaybackTicket(callIdA, '', PlaybackTicketScope.STREAM),
    ).rejects.toThrow(UnauthorizedException);

    await expect(
      callsService.validatePlaybackTicket(callIdA, 'unknown_ticket_value', PlaybackTicketScope.STREAM),
    ).rejects.toThrow(UnauthorizedException);
  });

  it('atomically enforces bounded request counts under concurrent DOWNLOAD and STREAM bursts', async () => {
    const dlIssued = await callsService.issuePlaybackTicket(
      callIdA,
      adminUserA,
      PlaybackTicketScope.DOWNLOAD,
    );
    expect(dlIssued.maxRequests).toBe(DOWNLOAD_TICKET_MAX_REQUESTS);

    // 10 concurrent download/range requests -> strictly 5 succeed, 5 fail
    const results = await Promise.allSettled(
      Array.from({ length: 10 }, () =>
        callsService.validatePlaybackTicket(
          callIdA,
          dlIssued.ticket!,
          PlaybackTicketScope.DOWNLOAD,
        ),
      ),
    );
    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(DOWNLOAD_TICKET_MAX_REQUESTS);
    expect(rejected).toHaveLength(10 - DOWNLOAD_TICKET_MAX_REQUESTS);
    expect(ticketRows[0].requestCount).toBe(DOWNLOAD_TICKET_MAX_REQUESTS);
  });

  it('streams 200, 206 Partial Content, and 416 Range Not Satisfiable with strict no-cache headers', async () => {
    const captureResponse = () => {
      const headers: Record<string, string> = {};
      const chunks: Buffer[] = [];
      let statusCode = 200;
      const stream = new PassThrough();
      stream.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      const res: any = Object.assign(stream, {
        statusCode: 200,
        setHeader: (k: string, v: any) => {
          headers[k.toLowerCase()] = String(v);
        },
        status: (code: number) => {
          statusCode = code;
          return res;
        },
        writeHead: (code: number, headMap: Record<string, any>) => {
          statusCode = code;
          for (const [k, v] of Object.entries(headMap)) {
            headers[k.toLowerCase()] = String(v);
          }
        },
      });
      return { res, getResult: () => ({ statusCode, headers, body: Buffer.concat(chunks) }) };
    };

    // 1. 200 full stream
    const full = captureResponse();
    await callsController.streamRecording(adminUserA, callIdA, { headers: {} }, full.res);
    await new Promise((r) => full.res.on('finish', r));
    const fullRes = full.getResult();
    expect(fullRes.statusCode).toBe(200);
    expect(fullRes.body.length).toBe(128);
    expect(fullRes.headers['cache-control']).toBe('no-store, no-cache, must-revalidate, private');
    expect(fullRes.headers['pragma']).toBe('no-cache');
    expect(fullRes.headers['x-content-type-options']).toBe('nosniff');
    expect(fullRes.headers['accept-ranges']).toBe('bytes');

    // 2. 206 Partial Content on download (supports browser download retries/ranges)
    const partialDl = captureResponse();
    await callsController.downloadRecording(
      adminUserA,
      callIdA,
      { headers: { range: 'bytes=10-29' } },
      partialDl.res,
    );
    await new Promise((r) => partialDl.res.on('finish', r));
    const partialRes = partialDl.getResult();
    expect(partialRes.statusCode).toBe(206);
    expect(partialRes.headers['content-range']).toBe('bytes 10-29/128');
    expect(partialRes.headers['content-length']).toBe('20');
    expect(partialRes.headers['content-disposition']).toContain('attachment; filename="recording-');
    expect(partialRes.headers['cache-control']).toBe('no-store, no-cache, must-revalidate, private');
    expect(Array.from(partialRes.body)).toEqual(Array.from({ length: 20 }, (_, i) => i + 10));

    // 3. 416 for inverted, out-of-bounds, suffix, and multi-range headers
    for (const badRange of ['bytes=200-300', 'bytes=50-10', 'bytes=-20', 'bytes=0-1,2-3', 'bytes=abc-def']) {
      const invalid = captureResponse();
      await callsController.streamRecording(
        adminUserA,
        callIdA,
        { headers: { range: badRange } },
        invalid.res,
      );
      const invalidRes = invalid.getResult();
      expect(invalidRes.statusCode).toBe(416);
      expect(invalidRes.headers['content-range']).toBe('bytes */128');
      expect(invalidRes.headers['cache-control']).toBe('no-store, no-cache, must-revalidate, private');
      expect(invalidRes.headers['x-content-type-options']).toBe('nosniff');
    }
  });

  it('handles external presigned recording URLs without issuing local DB tickets and redirects safely', async () => {
    const issued = await callsService.issuePlaybackTicket(
      callExternalA,
      adminUserA,
      PlaybackTicketScope.STREAM,
    );

    expect(issued.isExternal).toBe(true);
    expect(issued.ticket).toBeNull();
    expect(issued.url).toBe(callSessions[1].recordingUrl);
    expect(ticketRows).toHaveLength(0);

    const headers: Record<string, string> = {};
    const redirectSpy = vi.fn();
    const res: any = {
      setHeader: (k: string, v: any) => {
        headers[k.toLowerCase()] = String(v);
      },
      redirect: redirectSpy,
    };

    await callsController.streamRecording(adminUserA, callExternalA, { headers: {} }, res);
    expect(redirectSpy).toHaveBeenCalledWith(callSessions[1].recordingUrl);
    expect(headers['cache-control']).toBe('no-store, no-cache, must-revalidate, private');
    expect(headers['x-content-type-options']).toBe('nosniff');
  });

  it('enforces Bearer-only auth on ticket issuance and restricts ?ticket= solely to RecordingAccessGuard routes', async () => {
    const bearerGuard = new BearerOnlyJwtGuard();
    const { context: queryTokenCtx } = createMockContext({
      query: { token: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1MSJ9.sig' },
    });
    expect(() => bearerGuard.canActivate(queryTokenCtx)).toThrow(UnauthorizedException);

    // RecordingAccessGuard validates ?ticket= cleanly and attaches scoped AuthUser
    const issued = await callsService.issuePlaybackTicket(callIdA, adminUserA, PlaybackTicketScope.STREAM);
    const guard = new RecordingAccessGuard(new Reflector(), callsService);
    const streamHandler = Object.getOwnPropertyDescriptor(
      CallsController.prototype,
      'streamRecording',
    )!.value;
    const { context: streamCtx, req } = createMockContext({
      params: { id: callIdA },
      query: { ticket: issued.ticket },
      handler: streamHandler,
    });
    await expect(guard.canActivate(streamCtx)).resolves.toBe(true);
    expect(req.user).toEqual(adminUserA);

    // Array query pollution ?ticket=a&ticket=b is rejected
    const { context: pollutedCtx } = createMockContext({
      params: { id: callIdA },
      query: { ticket: [issued.ticket, issued.ticket] },
      handler: streamHandler,
    });
    await expect(guard.canActivate(pollutedCtx)).rejects.toThrow(UnauthorizedException);

    // Unrelated endpoints use JwtStrategy (never RecordingAccessGuard) -> ?ticket= has no effect
    const { JwtStrategy } = await import('../auth/jwt.strategy.js');
    const mockConfig: any = {
      get: (key: string) => (key === 'JWT_ACCESS_SECRET' ? 'test-secret-for-unit-spec' : 'test'),
    };
    const strategy = new JwtStrategy(mockConfig, mockPrisma);
    const jwtFromReq = (strategy as any)._jwtFromRequest;
    expect(
      jwtFromReq({
        url: `/api/customers?ticket=${issued.ticket}`,
        headers: {},
        query: { ticket: issued.ticket },
      }),
    ).toBeNull();
    expect(
      jwtFromReq({
        url: `/api/calls/${callIdA}/recording/stream?token=some-jwt`,
        headers: {},
        query: { token: 'some-jwt' },
      }),
    ).toBeNull();
  });

  it('enforces strict HTTP authentication precedence across Authorization header, ?ticket=, and rejects query-string ?token= JWTs', async () => {
    const jwtSecret = 'test_recording_precedence_jwt_secret_12345';
    const moduleRef = await Test.createTestingModule({
      imports: [
        PassportModule.register({ defaultStrategy: 'jwt' }),
        JwtModule.register({ secret: jwtSecret }),
      ],
      controllers: [CallsController],
      providers: [
        JwtStrategy,
        BearerOnlyJwtGuard,
        RecordingAccessGuard,
        { provide: CallsService, useValue: callsService },
        { provide: PrismaService, useValue: mockPrisma },
        {
          provide: ConfigService,
          useValue: {
            get: (key: string) => (key === 'JWT_ACCESS_SECRET' ? jwtSecret : 'test'),
          },
        },
      ],
    }).compile();

    const app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api');
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    await app.init();

    try {
      const jwtService = moduleRef.get(JwtService);
      const validJwt = jwtService.sign({
        sub: adminUserA.userId,
        tenantId: adminUserA.tenantId,
        role: adminUserA.role,
        type: 'ACCESS',
      });
      const expiredJwt = jwtService.sign(
        {
          sub: adminUserA.userId,
          tenantId: adminUserA.tenantId,
          role: adminUserA.role,
          type: 'ACCESS',
        },
        { expiresIn: -30 },
      );

      const issued = await callsService.issuePlaybackTicket(
        callIdA,
        adminUserA,
        PlaybackTicketScope.STREAM,
      );
      const validTicket = issued.ticket!;
      const streamPath = `/api/calls/${callIdA}/recording/stream`;

      // 1. Invalid JWT + valid ticket => 401
      await request(app.getHttpServer())
        .get(`${streamPath}?ticket=${encodeURIComponent(validTicket)}`)
        .set('Authorization', 'Bearer forged.invalid.jwt')
        .expect(401);

      // 2. Expired JWT + valid ticket => 401
      await request(app.getHttpServer())
        .get(`${streamPath}?ticket=${encodeURIComponent(validTicket)}`)
        .set('Authorization', `Bearer ${expiredJwt}`)
        .expect(401);

      // 3. Malformed Bearer header + valid ticket => 401
      await request(app.getHttpServer())
        .get(`${streamPath}?ticket=${encodeURIComponent(validTicket)}`)
        .set('Authorization', 'Bearer   ')
        .expect(401);

      await request(app.getHttpServer())
        .get(`${streamPath}?ticket=${encodeURIComponent(validTicket)}`)
        .set('Authorization', 'Bearer')
        .expect(401);

      // 4. Basic authorization + valid ticket => 401
      await request(app.getHttpServer())
        .get(`${streamPath}?ticket=${encodeURIComponent(validTicket)}`)
        .set('Authorization', 'Basic dXNlcjpwYXNz')
        .expect(401);

      // 5. Valid JWT + invalid/wrong-scope ticket => rejection (401/403)
      await request(app.getHttpServer())
        .get(`${streamPath}?ticket=invalid_unknown_ticket`)
        .set('Authorization', `Bearer ${validJwt}`)
        .expect(401);

      const dlIssued = await callsService.issuePlaybackTicket(
        callIdA,
        adminUserA,
        PlaybackTicketScope.DOWNLOAD,
      );
      await request(app.getHttpServer())
        .get(`${streamPath}?ticket=${encodeURIComponent(dlIssued.ticket!)}`)
        .set('Authorization', `Bearer ${validJwt}`)
        .expect(403);

      // 6. Valid JWT alone => 200 success
      await request(app.getHttpServer())
        .get(streamPath)
        .set('Authorization', `Bearer ${validJwt}`)
        .expect(200);

      // 7. Valid ticket alone => 200 success
      await request(app.getHttpServer())
        .get(`${streamPath}?ticket=${encodeURIComponent(validTicket)}`)
        .expect(200);

      // 8. Query-string ?token= JWT is rejected (401) everywhere: stream, download, and playback-ticket issuance;
      //    missing credentials also returns 401.
      await request(app.getHttpServer())
        .get(`${streamPath}?token=${encodeURIComponent(validJwt)}`)
        .expect(401);

      await request(app.getHttpServer())
        .get(`/api/calls/${callIdA}/recording/download?token=${encodeURIComponent(validJwt)}`)
        .expect(401);

      await request(app.getHttpServer()).get(streamPath).expect(401);

      await request(app.getHttpServer())
        .post(`/api/calls/${callIdA}/recording/playback-ticket?token=${encodeURIComponent(validJwt)}`)
        .send({ scope: 'STREAM' })
        .expect(401);
    } finally {
      await app.close();
    }
  });
});
