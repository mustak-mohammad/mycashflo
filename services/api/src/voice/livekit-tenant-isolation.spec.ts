import 'reflect-metadata';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
  ValidationPipe,
} from '@nestjs/common';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PassportModule } from '@nestjs/passport';
import { JwtModule, JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import request from 'supertest';
import { AgentDispatchClient, TokenVerifier } from 'livekit-server-sdk';
import { VoiceService } from './voice.service.js';
import { VoiceController } from './voice.controller.js';
import { DocumentDeliveryService } from './document-delivery.service.js';
import { CallsService } from '../calls/calls.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { JwtStrategy } from '../auth/jwt.strategy.js';
import { JwtAuthGuard } from '../auth/jwt-auth.guard.js';
import type { AuthUser } from '../auth/current-user.decorator.js';

describe('C-1: Cross-Tenant Voice and LiveKit Isolation', () => {
  const lkUrl = 'wss://mycashflo-c1-test.livekit.cloud';
  const lkApiKey = 'APILiveKitC1TestKey123';
  const lkApiSecret = 'LiveKitC1TestSecret12345678901234567890';
  const jwtSecret = 'test_jwt_access_secret_c1_voice_isolation';

  const tenantAUser: AuthUser = {
    userId: 'user_a_01',
    tenantId: 'tenant_a',
    role: 'AGENT',
    name: 'Agent A',
  };

  const tenantASupervisor: AuthUser = {
    userId: 'user_a_sup',
    tenantId: 'tenant_a',
    role: 'ADMIN',
    name: 'Admin A',
  };

  const tenantBUser: AuthUser = {
    userId: 'user_b_01',
    tenantId: 'tenant_b',
    role: 'AGENT',
    name: 'Agent B',
  };

  let customers: any[];
  let collectionCases: any[];
  let callSessions: any[];
  let mockPrisma: any;
  let mockConfig: any;
  let mockRecorder: any;
  let mockAuditLogs: any;
  let voiceService: VoiceService;
  let callsService: CallsService;

  const matchesWhere = (row: any, where: any): boolean => {
    if (!where) return true;
    if (where.OR) {
      return where.OR.some((cond: any) => matchesWhere(row, cond));
    }
    for (const [key, val] of Object.entries(where)) {
      if (val === undefined) continue;
      if (typeof val === 'object' && val !== null) {
        if ('not' in val) {
          if (row[key] === (val as any).not) return false;
          continue;
        }
        if ('in' in val && Array.isArray((val as any).in)) {
          if (!row[key] || !(val as any).in.includes(row[key])) return false;
          continue;
        }
      }
      if (row[key] !== val) {
        return false;
      }
    }
    return true;
  };

  beforeEach(() => {
    customers = [
      { id: 'cust_a1', tenantId: 'tenant_a', name: 'Tenant A Customer' },
      { id: 'cust_a2', tenantId: 'tenant_a', name: 'Tenant A Other Customer' },
      { id: 'cust_b1', tenantId: 'tenant_b', name: 'Tenant B Customer' },
    ];

    collectionCases = [
      { id: 'case_a1', tenantId: 'tenant_a', customerId: 'cust_a1', assignedTo: 'user_a_01', status: 'OPEN' },
      { id: 'case_b1', tenantId: 'tenant_b', customerId: 'cust_b1', assignedTo: 'user_b_01', status: 'OPEN' },
    ];

    callSessions = [
      {
        id: 'sess_a1',
        tenantId: 'tenant_a',
        userId: 'user_a_01',
        customerId: 'cust_a1',
        collectionCaseId: 'case_a1',
        livekitRoom: 'mcf-tenant_a-cust_a1-room1',
        recordingEgressId: 'egress_a1',
        recordingStatus: 'RECORDING',
      },
      {
        id: 'sess_b1',
        tenantId: 'tenant_b',
        userId: 'user_b_01',
        customerId: 'cust_b1',
        collectionCaseId: 'case_b1',
        livekitRoom: 'mcf-tenant_b-cust_b1-secretroom',
        recordingEgressId: 'egress_b1',
        recordingStatus: 'RECORDING',
      },
    ];

    mockPrisma = {
      customer: {
        findFirst: vi.fn().mockImplementation(async ({ where }) => {
          return customers.find((c) => matchesWhere(c, where)) || null;
        }),
      },
      collectionCase: {
        findFirst: vi.fn().mockImplementation(async ({ where }) => {
          return collectionCases.find((cc) => matchesWhere(cc, where)) || null;
        }),
        findMany: vi.fn().mockImplementation(async ({ where }) => {
          return collectionCases.filter((cc) => matchesWhere(cc, where));
        }),
      },
      followUpTask: {
        findMany: vi.fn().mockResolvedValue([]),
      },
      callSession: {
        findFirst: vi.fn().mockImplementation(async ({ where }) => {
          return callSessions.find((cs) => matchesWhere(cs, where)) || null;
        }),
        findMany: vi.fn().mockImplementation(async ({ where }) => {
          return callSessions.filter((cs) => matchesWhere(cs, where));
        }),
        create: vi.fn().mockImplementation(async ({ data }) => {
          const created = {
            id: `sess_new_${callSessions.length + 1}`,
            startedAt: new Date(),
            endedAt: null,
            ...data,
          };
          callSessions.push(created);
          return created;
        }),
        update: vi.fn().mockImplementation(async ({ where, data }) => {
          const found = callSessions.find((cs) => cs.id === where.id);
          if (!found) return null;
          Object.assign(found, data);
          return found;
        }),
        updateMany: vi.fn().mockImplementation(async ({ where, data }) => {
          let count = 0;
          for (const cs of callSessions) {
            if (matchesWhere(cs, where)) {
              Object.assign(cs, data);
              count++;
            }
          }
          return { count };
        }),
      },
    };

    mockConfig = {
      get: vi.fn().mockImplementation((key: string) => {
        if (key === 'LIVEKIT_URL') return lkUrl;
        if (key === 'LIVEKIT_API_KEY') return lkApiKey;
        if (key === 'LIVEKIT_API_SECRET') return lkApiSecret;
        if (key === 'NODE_ENV') return 'test';
        return undefined;
      }),
    };

    mockRecorder = {
      startRoomRecording: vi.fn().mockResolvedValue('egress_started_new'),
      stopRecording: vi.fn().mockResolvedValue(undefined),
      getRecording: vi.fn().mockResolvedValue({ status: 'NONE' }),
    };

    mockAuditLogs = {
      log: vi.fn().mockResolvedValue({ id: 'audit_01' }),
    };

    voiceService = new VoiceService(mockConfig, mockPrisma, mockRecorder);
    callsService = new CallsService(mockPrisma, mockRecorder, mockAuditLogs, undefined, mockConfig);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('1. generateToken Cross-Tenant Protection', () => {
    it('rejects Tenant A joining Tenant B room by roomName (AGENT, CUSTOMER, and OBSERVER)', async () => {
      for (const role of ['AGENT', 'CUSTOMER', 'OBSERVER'] as const) {
        await expect(
          voiceService.generateToken(tenantAUser, {
            roomName: 'mcf-tenant_b-cust_b1-secretroom',
            role,
          }),
        ).rejects.toThrow(ForbiddenException);
      }
    });

    it('rejects Tenant A joining Tenant B room via Tenant B callSessionId (including OBSERVER)', async () => {
      await expect(
        voiceService.generateToken(tenantASupervisor, {
          callSessionId: 'sess_b1',
          role: 'OBSERVER',
        }),
      ).rejects.toThrow(ForbiddenException);
    });

    it('rejects arbitrary non-persisted roomName supplied by caller', async () => {
      await expect(
        voiceService.generateToken(tenantAUser, {
          roomName: 'mcf-tenant_a-unregistered-room',
        }),
      ).rejects.toThrow(ForbiddenException);
    });

    it('rejects cross-tenant customerId and cross-tenant collectionCaseId', async () => {
      await expect(
        voiceService.generateToken(tenantAUser, { customerId: 'cust_b1' }),
      ).rejects.toThrow(NotFoundException);

      await expect(
        voiceService.generateToken(tenantAUser, { collectionCaseId: 'case_b1' }),
      ).rejects.toThrow(NotFoundException);

      await expect(
        voiceService.generateToken(tenantAUser, {
          customerId: 'cust_a2',
          collectionCaseId: 'case_a1',
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects invalid or nonexistent callSessionId and mismatched roomName/callSessionId', async () => {
      await expect(
        voiceService.generateToken(tenantAUser, { callSessionId: '' }),
      ).rejects.toThrow(BadRequestException);

      await expect(
        voiceService.generateToken(tenantAUser, { callSessionId: 'missing_session_id' }),
      ).rejects.toThrow(NotFoundException);

      await expect(
        voiceService.generateToken(tenantAUser, {
          callSessionId: 'sess_a1',
          roomName: 'mcf-tenant_b-cust_b1-secretroom',
        }),
      ).rejects.toThrow(ForbiddenException);
    });

    it('permits same-tenant token issuance for new room and persisted session observer access', async () => {
      const created = await voiceService.generateToken(tenantAUser, {
        customerId: 'cust_a1',
        collectionCaseId: 'case_a1',
      });

      expect(created.callSessionId).toBeDefined();
      expect(created.roomName).toContain('mcf-tenant_a-cust_a1-');

      const verifier = new TokenVerifier(lkApiKey, lkApiSecret);
      const claims = await verifier.verify(created.token);
      expect(claims.video?.room).toBe(created.roomName);

      const observerToken = await voiceService.generateToken(tenantASupervisor, {
        callSessionId: 'sess_a1',
        roomName: 'mcf-tenant_a-cust_a1-room1',
        role: 'OBSERVER',
      });
      const observerClaims = await verifier.verify(observerToken.token);
      expect(observerClaims.video?.room).toBe('mcf-tenant_a-cust_a1-room1');
      expect(observerClaims.video?.hidden).toBe(true);
    });
  });

  describe('2. dispatchAgent Cross-Tenant Protection', () => {
    it('rejects Tenant A dispatching an agent into Tenant B room without invoking LiveKit', async () => {
      const dispatchSpy = vi.spyOn(AgentDispatchClient.prototype, 'createDispatch');

      await expect(
        voiceService.dispatchAgent(tenantAUser, {
          roomName: 'mcf-tenant_b-cust_b1-secretroom',
        }),
      ).rejects.toThrow(ForbiddenException);

      await expect(
        voiceService.dispatchAgent(tenantAUser, {
          callSessionId: 'sess_b1',
          roomName: 'mcf-tenant_b-cust_b1-secretroom',
        }),
      ).rejects.toThrow(ForbiddenException);

      expect(dispatchSpy).not.toHaveBeenCalled();
    });

    it('rejects arbitrary room names not backed by a persisted tenant call session', async () => {
      const dispatchSpy = vi.spyOn(AgentDispatchClient.prototype, 'createDispatch');

      await expect(
        voiceService.dispatchAgent(tenantAUser, {
          roomName: 'arbitrary-unregistered-room',
        }),
      ).rejects.toThrow(ForbiddenException);

      expect(dispatchSpy).not.toHaveBeenCalled();
    });

    it('rejects invalid callSessionId and cross-tenant metadata customerId', async () => {
      const dispatchSpy = vi.spyOn(AgentDispatchClient.prototype, 'createDispatch');

      await expect(
        voiceService.dispatchAgent(tenantAUser, {
          roomName: 'mcf-tenant_a-cust_a1-room1',
          callSessionId: 'nonexistent_session',
        }),
      ).rejects.toThrow(NotFoundException);

      await expect(
        voiceService.dispatchAgent(tenantAUser, {
          roomName: 'mcf-tenant_a-cust_a1-room1',
          metadata: { customerId: 'cust_b1' },
        }),
      ).rejects.toThrow(NotFoundException);

      expect(dispatchSpy).not.toHaveBeenCalled();
    });

    it('permits same-tenant dispatch into persisted call session room', async () => {
      const dispatchSpy = vi
        .spyOn(AgentDispatchClient.prototype, 'createDispatch')
        .mockResolvedValueOnce({ id: 'AD_same_tenant_01' } as any);

      const res = await voiceService.dispatchAgent(tenantAUser, {
        roomName: 'mcf-tenant_a-cust_a1-room1',
        callSessionId: 'sess_a1',
      });

      expect(dispatchSpy).toHaveBeenCalledTimes(1);
      expect(res.dispatchId).toBe('AD_same_tenant_01');
      expect(res.callSessionId).toBe('sess_a1');
    });
  });

  describe('3. startRecording Cross-Tenant & Session Protection', () => {
    it('rejects Tenant A starting recording for Tenant B session or room without calling RecorderService', async () => {
      await expect(
        voiceService.startRecording(tenantAUser, {
          roomName: 'mcf-tenant_b-cust_b1-secretroom',
          callSessionId: 'sess_b1',
        }),
      ).rejects.toThrow(ForbiddenException);

      await expect(
        voiceService.startRecording(tenantAUser, {
          roomName: 'mcf-tenant_b-cust_b1-secretroom',
          callSessionId: 'sess_a1',
        }),
      ).rejects.toThrow(ForbiddenException);

      await expect(
        voiceService.startRecording(tenantAUser, {
          roomName: 'mcf-tenant_a-cust_a1-room1',
          callSessionId: 'sess_b1',
        }),
      ).rejects.toThrow(ForbiddenException);

      expect(mockRecorder.startRoomRecording).not.toHaveBeenCalled();
    });

    it('rejects missing or invalid callSessionId without calling RecorderService', async () => {
      await expect(
        voiceService.startRecording(tenantAUser, {
          roomName: 'mcf-tenant_a-cust_a1-room1',
        } as any),
      ).rejects.toThrow(BadRequestException);

      await expect(
        voiceService.startRecording(tenantAUser, {
          roomName: 'mcf-tenant_a-cust_a1-room1',
          callSessionId: '   ',
        }),
      ).rejects.toThrow(BadRequestException);

      await expect(
        voiceService.startRecording(tenantAUser, {
          roomName: 'mcf-tenant_a-cust_a1-room1',
          callSessionId: 'invalid_call_session',
        }),
      ).rejects.toThrow(NotFoundException);

      expect(mockRecorder.startRoomRecording).not.toHaveBeenCalled();
    });

    it('starts recording when same-tenant callSessionId owns the room', async () => {
      const res = await voiceService.startRecording(tenantAUser, {
        roomName: 'mcf-tenant_a-cust_a1-room1',
        callSessionId: 'sess_a1',
      });

      expect(mockRecorder.startRoomRecording).toHaveBeenCalledWith('mcf-tenant_a-cust_a1-room1');
      expect(res.egressId).toBe('egress_started_new');
      expect(res.callSessionId).toBe('sess_a1');
      expect(callSessions[0].recordingEgressId).toBe('egress_started_new');
      expect(callSessions[0].recordingStatus).toBe('RECORDING');
    });
  });

  describe('4. stopRecording Cross-Tenant & Egress Protection', () => {
    it('rejects Tenant A stopping Tenant B recording with or without callSessionId', async () => {
      await expect(
        voiceService.stopRecording(tenantAUser, {
          egressId: 'egress_b1',
          callSessionId: 'sess_b1',
        }),
      ).rejects.toThrow(ForbiddenException);

      await expect(
        voiceService.stopRecording(tenantAUser, {
          egressId: 'egress_b1',
        }),
      ).rejects.toThrow(ForbiddenException);

      await expect(
        voiceService.stopRecording(tenantAUser, {
          egressId: 'egress_b1',
          callSessionId: 'sess_a1',
        }),
      ).rejects.toThrow(ForbiddenException);

      expect(mockRecorder.stopRecording).not.toHaveBeenCalled();
    });

    it('rejects arbitrary egress IDs and invalid callSessionId without calling RecorderService', async () => {
      await expect(
        voiceService.stopRecording(tenantAUser, {
          egressId: 'arbitrary_egress_id',
        }),
      ).rejects.toThrow(ForbiddenException);

      await expect(
        voiceService.stopRecording(tenantAUser, {
          egressId: 'egress_a1',
          callSessionId: '  ',
        }),
      ).rejects.toThrow(BadRequestException);

      await expect(
        voiceService.stopRecording(tenantAUser, {
          egressId: 'egress_a1',
          callSessionId: 'invalid_call_session',
        }),
      ).rejects.toThrow(NotFoundException);

      expect(mockRecorder.stopRecording).not.toHaveBeenCalled();
    });

    it('permits same-tenant stopRecording both with callSessionId and via persisted egress ownership', async () => {
      const resWithSession = await voiceService.stopRecording(tenantAUser, {
        egressId: 'egress_a1',
        callSessionId: 'sess_a1',
      });
      expect(mockRecorder.stopRecording).toHaveBeenCalledWith('egress_a1');
      expect(resWithSession.status).toBe('PROCESSING');
      expect(callSessions[0].recordingStatus).toBe('PROCESSING');

      const resByEgress = await voiceService.stopRecording(tenantBUser, {
        egressId: 'egress_b1',
      });
      expect(mockRecorder.stopRecording).toHaveBeenCalledWith('egress_b1');
      expect(resByEgress.callSessionId).toBe('sess_b1');
    });
  });

  describe('5. CallsService.create & CallsService.update Session Deduplication & Hijack Prevention', () => {
    it('blocks Tenant A from registering a CallSession claiming Tenant B livekitRoom or recordingEgressId', async () => {
      await expect(
        callsService.create(tenantAUser, {
          customerId: 'cust_a1',
          livekitRoom: 'mcf-tenant_b-cust_b1-secretroom',
        }),
      ).rejects.toThrow(ForbiddenException);

      await expect(
        callsService.create(tenantAUser, {
          customerId: 'cust_a1',
          recordingEgressId: 'egress_b1',
        }),
      ).rejects.toThrow(ForbiddenException);
    });

    it('updates existing CallSession created by generateToken without creating a duplicate row', async () => {
      const issued = await voiceService.generateToken(tenantAUser, {
        customerId: 'cust_a1',
        collectionCaseId: 'case_a1',
      });
      const countAfterToken = callSessions.length;

      const startedRec = await voiceService.startRecording(tenantAUser, {
        roomName: issued.roomName,
        callSessionId: issued.callSessionId!,
      });

      const updatedViaPatch = await callsService.update(issued.callSessionId!, tenantAUser, {
        customerId: 'cust_a1',
        duration: 42,
        outcome: 'PROMISE_TO_PAY' as any,
        summary: 'Completed call summary',
        livekitRoom: issued.roomName,
        recordingEgressId: startedRec.egressId,
      });

      expect(updatedViaPatch.id).toBe(issued.callSessionId);
      expect(callSessions).toHaveLength(countAfterToken);
      expect(updatedViaPatch.duration).toBe(42);
      expect(updatedViaPatch.summary).toBe('Completed call summary');

      // Calling CallsService.create with matching open livekitRoom/callSessionId also updates instead of duplicating
      const issued2 = await voiceService.generateToken(tenantAUser, { customerId: 'cust_a1' });
      const countBeforeCreate = callSessions.length;
      const completedViaCreate = await callsService.create(tenantAUser, {
        livekitRoom: issued2.roomName,
        customerId: 'cust_a1',
        duration: 15,
        summary: 'Deduplicated create',
      });
      expect(completedViaCreate.id).toBe(issued2.callSessionId);
      expect(callSessions).toHaveLength(countBeforeCreate);

      // Cross-tenant PATCH update is rejected
      await expect(
        callsService.update('sess_b1', tenantAUser, { duration: 10 }),
      ).rejects.toThrow(NotFoundException);
    });
  });

  describe('6. VoiceController HTTP DTO Enforcement', () => {
    let app: INestApplication;
    let jwtService: JwtService;

    beforeEach(async () => {
      const moduleRef = await Test.createTestingModule({
        imports: [
          PassportModule.register({ defaultStrategy: 'jwt' }),
          JwtModule.register({ secret: jwtSecret }),
        ],
        controllers: [VoiceController],
        providers: [
          JwtStrategy,
          JwtAuthGuard,
          { provide: VoiceService, useValue: voiceService },
          { provide: DocumentDeliveryService, useValue: {} },
          {
            provide: PrismaService,
            useValue: {
              user: {
                findUnique: vi.fn().mockResolvedValue({
                  id: 'user_a_01',
                  role: 'AGENT',
                  tenantId: 'tenant_a',
                  isActive: true,
                  tokensValidAfter: null,
                }),
              },
            },
          },
          {
            provide: ConfigService,
            useValue: {
              get: (key: string) => (key === 'JWT_ACCESS_SECRET' ? jwtSecret : 'test'),
            },
          },
        ],
      }).compile();

      app = moduleRef.createNestApplication();
      app.useGlobalPipes(
        new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
      );
      await app.init();
      jwtService = moduleRef.get(JwtService);
    });

    afterEach(async () => {
      await app?.close();
    });

    it('rejects POST /voice/recording/start without callSessionId at ValidationPipe and never calls RecorderService', async () => {
      const token = jwtService.sign({ sub: 'user_a_01', tenantId: 'tenant_a', role: 'AGENT', type: 'ACCESS' });

      const res = await request(app.getHttpServer())
        .post('/voice/recording/start')
        .set('Authorization', `Bearer ${token}`)
        .send({ roomName: 'mcf-tenant_b-cust_b1-secretroom' });

      expect(res.status).toBe(400);
      expect(mockRecorder.startRoomRecording).not.toHaveBeenCalled();
    });

    it('returns 403 Forbidden on cross-tenant LiveKit HTTP endpoints', async () => {
      const token = jwtService.sign({ sub: 'user_a_01', tenantId: 'tenant_a', role: 'AGENT', type: 'ACCESS' });

      const tokenRes = await request(app.getHttpServer())
        .post('/voice/token')
        .set('Authorization', `Bearer ${token}`)
        .send({ roomName: 'mcf-tenant_b-cust_b1-secretroom', role: 'OBSERVER' });
      expect(tokenRes.status).toBe(403);

      const startRes = await request(app.getHttpServer())
        .post('/voice/recording/start')
        .set('Authorization', `Bearer ${token}`)
        .send({ roomName: 'mcf-tenant_b-cust_b1-secretroom', callSessionId: 'sess_b1' });
      expect(startRes.status).toBe(403);

      const stopRes = await request(app.getHttpServer())
        .post('/voice/recording/stop')
        .set('Authorization', `Bearer ${token}`)
        .send({ egressId: 'egress_b1' });
      expect(stopRes.status).toBe(403);

      expect(mockRecorder.startRoomRecording).not.toHaveBeenCalled();
      expect(mockRecorder.stopRecording).not.toHaveBeenCalled();
    });
  });
});
