import 'reflect-metadata';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  BadRequestException,
  ForbiddenException,
  ValidationPipe,
} from '@nestjs/common';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PassportModule } from '@nestjs/passport';
import { JwtModule, JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import request from 'supertest';
import * as fs from 'fs';
import * as path from 'path';
import { AccessToken, AgentDispatchClient, TokenVerifier } from 'livekit-server-sdk';
import { VoiceService } from './voice.service.js';
import { VoiceController } from './voice.controller.js';
import { DocumentDeliveryService } from './document-delivery.service.js';
import { CallsService } from '../calls/calls.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { JwtStrategy } from '../auth/jwt.strategy.js';
import { JwtAuthGuard } from '../auth/jwt-auth.guard.js';
import type { AuthUser } from '../auth/current-user.decorator.js';

describe('C-1 Approved Same-Tenant Voice & Call Authorization Policy', () => {
  const lkUrl = 'wss://mycashflo-policy-test.livekit.cloud';
  const lkApiKey = 'APILiveKitPolicyKey12345';
  const lkApiSecret = 'LiveKitPolicySecret12345678901234567890';
  const jwtSecret = 'test_jwt_access_secret_same_tenant_policy';

  const agent1: AuthUser = {
    userId: 'agent_1',
    tenantId: 'tenant_1',
    role: 'AGENT',
    name: 'Agent One',
  };
  const agent2: AuthUser = {
    userId: 'agent_2',
    tenantId: 'tenant_1',
    role: 'AGENT',
    name: 'Agent Two',
  };
  const managerUser: AuthUser = {
    userId: 'manager_1',
    tenantId: 'tenant_1',
    role: 'MANAGER',
    name: 'Manager One',
  };
  const adminUser: AuthUser = {
    userId: 'admin_1',
    tenantId: 'tenant_1',
    role: 'ADMIN',
    name: 'Admin One',
  };
  const superAdminUser: AuthUser = {
    userId: 'super_admin_1',
    tenantId: 'tenant_1',
    role: 'SUPER_ADMIN',
    name: 'Super Admin',
  };

  let customers: any[];
  let collectionCases: any[];
  let followUpTasks: any[];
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
        if ('gte' in val) {
          const rowTime = row[key] ? new Date(row[key]).getTime() : 0;
          if (rowTime < new Date((val as any).gte).getTime()) return false;
          continue;
        }
      }
      if (row[key] !== val) return false;
    }
    return true;
  };

  beforeEach(() => {
    customers = [
      { id: 'cust_assigned_case', tenantId: 'tenant_1', name: 'Case Assigned Co', phone: '+919876543210', voiceConsent: 'OPTED_IN', outstandingBalance: 15000 },
      { id: 'cust_assigned_task', tenantId: 'tenant_1', name: 'Task Assigned Co', phone: '+919876543211', voiceConsent: 'OPTED_IN', outstandingBalance: 22000 },
      { id: 'cust_unassigned', tenantId: 'tenant_1', name: 'Unassigned Co', phone: '+919876543212', voiceConsent: 'OPTED_IN', outstandingBalance: 90000 },
      { id: 'cust_other_tenant', tenantId: 'tenant_2', name: 'Other Tenant Co', phone: '+919876543213', voiceConsent: 'OPTED_IN', outstandingBalance: 50000 },
    ];

    collectionCases = [
      { id: 'case_agent1', tenantId: 'tenant_1', customerId: 'cust_assigned_case', assignedTo: 'agent_1', status: 'OPEN' },
      { id: 'case_agent2_on_task_cust', tenantId: 'tenant_1', customerId: 'cust_assigned_task', assignedTo: 'agent_2', status: 'IN_PROGRESS' },
      { id: 'case_agent2', tenantId: 'tenant_1', customerId: 'cust_unassigned', assignedTo: 'agent_2', status: 'OPEN' },
    ];

    followUpTasks = [
      { id: 'task_agent1', tenantId: 'tenant_1', customerId: 'cust_assigned_task', assignedTo: 'agent_1', done: false },
    ];

    callSessions = [
      // Created by agent_2, but customer is assigned to agent_1
      {
        id: 'sess_peer_assigned',
        tenantId: 'tenant_1',
        userId: 'agent_2',
        customerId: 'cust_assigned_case',
        collectionCaseId: 'case_agent1',
        livekitRoom: 'mcf-tenant_1-cust_assigned_case-peer1',
        recordingEgressId: 'egress_peer_assigned',
        recordingStatus: 'RECORDING',
        duration: 120,
        endedAt: null,
        startedAt: new Date(Date.now() - 3600_000),
      },
      // Created by agent_2 for unassigned customer
      {
        id: 'sess_peer_unassigned',
        tenantId: 'tenant_1',
        userId: 'agent_2',
        customerId: 'cust_unassigned',
        collectionCaseId: 'case_agent2',
        livekitRoom: 'mcf-tenant_1-cust_unassigned-peer2',
        recordingEgressId: 'egress_peer_unassigned',
        recordingStatus: 'RECORDING',
        endedAt: null,
        startedAt: new Date(Date.now() - 3600_000),
      },
      // Customerless session created by agent_1 themselves
      {
        id: 'sess_customerless',
        tenantId: 'tenant_1',
        userId: 'agent_1',
        customerId: null,
        collectionCaseId: null,
        livekitRoom: 'mcf-tenant_1-general-nokey',
        recordingEgressId: 'egress_customerless',
        recordingStatus: 'RECORDING',
        endedAt: null,
        startedAt: new Date(Date.now() - 3600_000),
      },
    ];

    mockPrisma = {
      tenant: {
        findUnique: vi.fn().mockResolvedValue({ id: 'tenant_1', name: 'Test Corp' }),
      },
      customer: {
        findFirst: vi.fn().mockImplementation(async ({ where }) => {
          return customers.find((c) => matchesWhere(c, where)) || null;
        }),
        update: vi.fn().mockImplementation(async ({ where, data }) => {
          const found = customers.find((c) => c.id === where.id);
          if (found) Object.assign(found, data);
          return found || null;
        }),
      },
      invoice: {
        findFirst: vi.fn().mockImplementation(async ({ where }) => {
          const list = [
            {
              id: 'inv_assigned_case',
              number: 'INV-A1',
              customerId: 'cust_assigned_case',
              tenantId: 'tenant_1',
              outstanding: 15000,
              status: 'OVERDUE',
              dueDate: new Date('2026-12-01'),
            },
            {
              id: 'inv_unassigned',
              number: 'INV-U1',
              customerId: 'cust_unassigned',
              tenantId: 'tenant_1',
              outstanding: 90000,
              status: 'OVERDUE',
              dueDate: new Date('2026-12-01'),
            },
          ];
          return (
            list.find((inv) => {
              if (where?.id && inv.id !== where.id) return false;
              if (where?.tenantId && inv.tenantId !== where.tenantId) return false;
              if (where?.customerId && inv.customerId !== where.customerId) return false;
              if (where?.status?.in && !where.status.in.includes(inv.status)) return false;
              return true;
            }) || null
          );
        }),
      },
      paymentPromise: {
        create: vi.fn().mockResolvedValue({ id: 'ptp_policy_01' }),
      },
      voicePrompt: {
        findFirst: vi.fn().mockResolvedValue(null),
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
        findMany: vi.fn().mockImplementation(async ({ where }) => {
          return followUpTasks.filter((t) => matchesWhere(t, where));
        }),
      },
      callSession: {
        findFirst: vi.fn().mockImplementation(async ({ where }) => {
          return callSessions.find((cs) => matchesWhere(cs, where)) || null;
        }),
        findMany: vi.fn().mockImplementation(async ({ where }) => {
          return callSessions.filter((cs) => matchesWhere(cs, where));
        }),
        count: vi.fn().mockImplementation(async ({ where }) => {
          return callSessions.filter((cs) => matchesWhere(cs, where)).length;
        }),
        create: vi.fn().mockImplementation(async ({ data }) => {
          const rec = {
            id: `sess_created_${callSessions.length + 1}`,
            startedAt: new Date(),
            endedAt: null,
            ...data,
          };
          callSessions.push(rec);
          return rec;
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
      startRoomRecording: vi.fn().mockResolvedValue('egress_started_policy'),
      stopRecording: vi.fn().mockResolvedValue(undefined),
      getRecording: vi.fn().mockResolvedValue({ status: 'COMPLETE', url: 'https://cdn.test/rec.ogg' }),
    };

    mockAuditLogs = {
      log: vi.fn().mockResolvedValue({ id: 'audit_policy_01' }),
    };

    voiceService = new VoiceService(mockConfig, mockPrisma, mockRecorder);
    callsService = new CallsService(mockPrisma, mockRecorder, mockAuditLogs, undefined, mockConfig);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    const uploadDir = callsService.getUploadsDir('tenant_1');
    try {
      if (fs.existsSync(uploadDir)) {
        for (const f of await fs.promises.readdir(uploadDir)) {
          await fs.promises.unlink(path.join(uploadDir, f));
        }
        await fs.promises.rmdir(uploadDir);
      }
    } catch {}
  });

  describe('1. AGENT Call Initiation Rules', () => {
    it('rejects AGENT Quick Call with no customer in generateToken', async () => {
      const signSpy = vi.spyOn(AccessToken.prototype, 'toJwt');

      await expect(voiceService.generateToken(agent1, {})).rejects.toThrow(ForbiddenException);
      expect(signSpy).not.toHaveBeenCalled();
    });

    it('rejects AGENT call initiation for an unassigned customer', async () => {
      const signSpy = vi.spyOn(AccessToken.prototype, 'toJwt');

      await expect(
        voiceService.generateToken(agent1, { customerId: 'cust_unassigned' }),
      ).rejects.toThrow(ForbiddenException);

      expect(signSpy).not.toHaveBeenCalled();
    });

    it('allows AGENT call initiation for customer assigned via CollectionCase or FollowUpTask', async () => {
      const caseRes = await voiceService.generateToken(agent1, {
        customerId: 'cust_assigned_case',
        collectionCaseId: 'case_agent1',
      });
      expect(caseRes.token).toBeDefined();
      expect(caseRes.callSessionId).toBeDefined();

      const taskRes = await voiceService.generateToken(agent1, {
        customerId: 'cust_assigned_task',
      });
      expect(taskRes.token).toBeDefined();
      expect(taskRes.callSessionId).toBeDefined();
    });

    it('rejects AGENT when supplying an unassigned or mismatched collectionCaseId even on assigned customer', async () => {
      await expect(
        voiceService.generateToken(agent1, {
          customerId: 'cust_assigned_task',
          collectionCaseId: 'case_agent2_on_task_cust',
        }),
      ).rejects.toThrow(ForbiddenException);

      await expect(
        voiceService.generateToken(agent1, {
          customerId: 'cust_assigned_case',
          collectionCaseId: 'case_agent2',
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it('blocks AGENT bypass via CallsService.create and CallsService.initiateOutboundCall', async () => {
      // Quick Call without customer
      await expect(
        callsService.create(agent1, { duration: 10 }),
      ).rejects.toThrow(ForbiddenException);

      // Unassigned customer create
      await expect(
        callsService.create(agent1, { customerId: 'cust_unassigned', duration: 10 }),
      ).rejects.toThrow(ForbiddenException);

      // Unassigned collectionCase create (even on task-assigned customer)
      await expect(
        callsService.create(agent1, {
          customerId: 'cust_assigned_task',
          collectionCaseId: 'case_agent2_on_task_cust',
        }),
      ).rejects.toThrow(ForbiddenException);

      // Outbound call to unassigned customer
      await expect(
        callsService.initiateOutboundCall(agent1, {
          customerId: 'cust_unassigned',
          phone: '+919876543212',
        }),
      ).rejects.toThrow(ForbiddenException);

      // Outbound call with unassigned collection case on task-assigned customer
      await expect(
        callsService.initiateOutboundCall(agent1, {
          customerId: 'cust_assigned_task',
          collectionCaseId: 'case_agent2_on_task_cust',
          phone: '+919876543211',
        }),
      ).rejects.toThrow(ForbiddenException);

      // Assigned customer succeeds for create and initiateOutboundCall
      const created = await callsService.create(agent1, {
        customerId: 'cust_assigned_task',
      });
      expect(created.customerId).toBe('cust_assigned_task');

      const outbound = await callsService.initiateOutboundCall(agent1, {
        customerId: 'cust_assigned_case',
        collectionCaseId: 'case_agent1',
        phone: '+919876543210',
      });
      expect(outbound.callSid).toBeDefined();
    });

    it('preserves ADMIN, MANAGER, and SUPER_ADMIN workflows including Quick Calls and tenant-wide access', async () => {
      for (const user of [managerUser, adminUser, superAdminUser]) {
        const quick = await voiceService.generateToken(user, {});
        expect(quick.token).toBeDefined();
        expect(quick.callSessionId).toBeDefined();

        const unassigned = await voiceService.generateToken(user, {
          customerId: 'cust_unassigned',
        });
        expect(unassigned.token).toBeDefined();
      }
    });
  });

  describe('2. AGENT Access to Existing Call Sessions & Recordings', () => {
    it('allows AGENT to access another user session when its customer is assigned to that AGENT', async () => {
      const dispatchSpy = vi
        .spyOn(AgentDispatchClient.prototype, 'createDispatch')
        .mockResolvedValueOnce({ id: 'AD_peer_01' } as any);

      // generateToken rejoin on peer session
      const rejoin = await voiceService.generateToken(agent1, {
        callSessionId: 'sess_peer_assigned',
      });
      expect(rejoin.roomName).toBe('mcf-tenant_1-cust_assigned_case-peer1');

      // dispatchAgent on peer session
      const dispatched = await voiceService.dispatchAgent(agent1, {
        roomName: 'mcf-tenant_1-cust_assigned_case-peer1',
        callSessionId: 'sess_peer_assigned',
      });
      expect(dispatchSpy).toHaveBeenCalledTimes(1);
      expect(dispatched.callSessionId).toBe('sess_peer_assigned');

      // startRecording & stopRecording on peer session
      const started = await voiceService.startRecording(agent1, {
        roomName: 'mcf-tenant_1-cust_assigned_case-peer1',
        callSessionId: 'sess_peer_assigned',
      });
      expect(started.egressId).toBe('egress_started_policy');

      const stopped = await voiceService.stopRecording(agent1, {
        egressId: 'egress_started_policy',
        callSessionId: 'sess_peer_assigned',
      });
      expect(stopped.status).toBe('PROCESSING');

      // CallsService list, read, report, update, outcome, saveRecording, resolveRecording
      const list = await callsService.findAll(agent1, {});
      expect(list.data.map((c) => c.id)).toContain('sess_peer_assigned');
      expect(list.data.map((c) => c.id)).not.toContain('sess_peer_unassigned');
      expect(list.data.map((c) => c.id)).not.toContain('sess_customerless');

      const single = await callsService.findOne('sess_peer_assigned', agent1);
      expect(single.id).toBe('sess_peer_assigned');

      const report = await callsService.getCallForReport('sess_peer_assigned', agent1);
      expect(report.call.id).toBe('sess_peer_assigned');

      const updated = await callsService.update('sess_peer_assigned', agent1, { duration: 150 });
      expect(updated.duration).toBe(150);

      const outcomeRes = await callsService.updateOutcome('sess_peer_assigned', agent1, {
        outcome: 'CALLBACK_REQUESTED' as any,
        notes: 'Assigned customer requested callback',
      });
      expect(outcomeRes.outcome).toBe('CALLBACK_REQUESTED');

      const resolved = await callsService.resolveRecording('sess_peer_assigned', agent1);
      expect(resolved.status).toBe('AVAILABLE');

      const savedRec = await callsService.saveRecording(
        'sess_peer_assigned',
        agent1,
        Buffer.from('AUDIO_STREAM_DATA_BYTES_FOR_ASSIGNED_AGENT'),
      );
      expect(savedRec.status).toBe('AVAILABLE');
    });

    it('denies AGENT access to peer session for unassigned customer and customerless sessions without calling LiveKit/Recorder', async () => {
      const dispatchSpy = vi.spyOn(AgentDispatchClient.prototype, 'createDispatch');

      for (const badTarget of [
        { sessionId: 'sess_peer_unassigned', room: 'mcf-tenant_1-cust_unassigned-peer2', egress: 'egress_peer_unassigned' },
        { sessionId: 'sess_customerless', room: 'mcf-tenant_1-general-nokey', egress: 'egress_customerless' },
      ]) {
        await expect(
          voiceService.generateToken(agent1, { callSessionId: badTarget.sessionId }),
        ).rejects.toThrow(ForbiddenException);

        await expect(
          voiceService.generateToken(agent1, { roomName: badTarget.room }),
        ).rejects.toThrow(ForbiddenException);

        await expect(
          voiceService.dispatchAgent(agent1, { roomName: badTarget.room, callSessionId: badTarget.sessionId }),
        ).rejects.toThrow(ForbiddenException);

        await expect(
          voiceService.startRecording(agent1, { roomName: badTarget.room, callSessionId: badTarget.sessionId }),
        ).rejects.toThrow(ForbiddenException);

        await expect(
          voiceService.stopRecording(agent1, { egressId: badTarget.egress, callSessionId: badTarget.sessionId }),
        ).rejects.toThrow(ForbiddenException);

        await expect(
          voiceService.stopRecording(agent1, { egressId: badTarget.egress }),
        ).rejects.toThrow(ForbiddenException);

        await expect(callsService.findOne(badTarget.sessionId, agent1)).rejects.toThrow(ForbiddenException);
        await expect(callsService.getCallForReport(badTarget.sessionId, agent1)).rejects.toThrow(ForbiddenException);
        await expect(callsService.update(badTarget.sessionId, agent1, { duration: 99 })).rejects.toThrow(ForbiddenException);
        await expect(
          callsService.updateOutcome(badTarget.sessionId, agent1, { outcome: 'OTHER' as any }),
        ).rejects.toThrow(ForbiddenException);
        await expect(callsService.getRecordingFilePath(badTarget.sessionId, agent1)).rejects.toThrow(ForbiddenException);
        await expect(callsService.resolveRecording(badTarget.sessionId, agent1)).rejects.toThrow(ForbiddenException);
        await expect(
          callsService.saveRecording(badTarget.sessionId, agent1, Buffer.from('UNAUTHORIZED_AUDIO')),
        ).rejects.toThrow(ForbiddenException);
      }

      // Filtering findAll/exportCsv with an unassigned customerId cannot bypass AGENT scope
      await expect(callsService.findAll(agent1, { customerId: 'cust_unassigned' })).rejects.toThrow(ForbiddenException);
      await expect(callsService.exportCsv(agent1, { customerId: 'cust_unassigned' })).rejects.toThrow(ForbiddenException);

      expect(dispatchSpy).not.toHaveBeenCalled();
      expect(mockRecorder.startRoomRecording).not.toHaveBeenCalled();
      expect(mockRecorder.stopRecording).not.toHaveBeenCalled();
      expect(mockRecorder.getRecording).not.toHaveBeenCalled();
    });

    it('revokes AGENT access immediately after customer assignment is removed (including sessions created by that AGENT)', async () => {
      // Agent 1 initiates a valid session while assigned
      const tokenRes = await voiceService.generateToken(agent1, {
        customerId: 'cust_assigned_case',
        collectionCaseId: 'case_agent1',
      });
      const ownSessionId = tokenRes.callSessionId!;
      const started = await voiceService.startRecording(agent1, {
        roomName: tokenRes.roomName,
        callSessionId: ownSessionId,
      });

      // Assignment is removed (reassigned to agent_2)
      collectionCases[0].assignedTo = 'agent_2';

      await expect(
        voiceService.generateToken(agent1, { callSessionId: ownSessionId }),
      ).rejects.toThrow(ForbiddenException);
      await expect(
        voiceService.dispatchAgent(agent1, { roomName: tokenRes.roomName, callSessionId: ownSessionId }),
      ).rejects.toThrow(ForbiddenException);
      await expect(
        voiceService.startRecording(agent1, { roomName: tokenRes.roomName, callSessionId: ownSessionId }),
      ).rejects.toThrow(ForbiddenException);
      await expect(
        voiceService.stopRecording(agent1, { egressId: started.egressId, callSessionId: ownSessionId }),
      ).rejects.toThrow(ForbiddenException);
      await expect(callsService.findOne(ownSessionId, agent1)).rejects.toThrow(ForbiddenException);
      await expect(callsService.resolveRecording(ownSessionId, agent1)).rejects.toThrow(ForbiddenException);
      expect(mockRecorder.stopRecording).not.toHaveBeenCalled();
    });
  });

  describe('3. Hidden OBSERVER Role Policy', () => {
    it('allows ADMIN and SUPER_ADMIN to request OBSERVER access', async () => {
      const verifier = new TokenVerifier(lkApiKey, lkApiSecret);

      for (const privUser of [adminUser, superAdminUser]) {
        const res = await voiceService.generateToken(privUser, {
          callSessionId: 'sess_peer_assigned',
          role: 'OBSERVER',
        });
        const claims = await verifier.verify(res.token);
        expect(claims.video?.hidden).toBe(true);
        expect(claims.video?.canPublish).toBe(false);
        expect(res.role).toBe('OBSERVER');
      }
    });

    it('denies OBSERVER requests from MANAGER, AGENT, CUSTOMER, and other roles without invoking LiveKit', async () => {
      const signSpy = vi.spyOn(AccessToken.prototype, 'toJwt');

      const unauthorizedUsers: AuthUser[] = [
        managerUser,
        agent1,
        { userId: 'cust_user_1', tenantId: 'tenant_1', role: 'CUSTOMER', name: 'Customer User' },
        { userId: 'viewer_1', tenantId: 'tenant_1', role: 'VIEWER', name: 'Viewer' },
      ];

      for (const caller of unauthorizedUsers) {
        await expect(
          voiceService.generateToken(caller, {
            callSessionId: 'sess_peer_assigned',
            role: 'OBSERVER',
          }),
        ).rejects.toThrow(ForbiddenException);
      }

      expect(signSpy).not.toHaveBeenCalled();
    });

    it('enforces OBSERVER authorization via VoiceController HTTP endpoint without downgrading role', async () => {
      let app: INestApplication;
      let currentAuthUser: any = {
        id: 'manager_1',
        role: 'MANAGER',
        tenantId: 'tenant_1',
        isActive: true,
        tokensValidAfter: null,
      };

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
                findUnique: vi.fn().mockImplementation(async () => currentAuthUser),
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
      const jwtService = moduleRef.get(JwtService);

      const managerToken = jwtService.sign({ sub: 'manager_1', tenantId: 'tenant_1', role: 'MANAGER', type: 'ACCESS' });
      const managerRes = await request(app.getHttpServer())
        .post('/voice/token')
        .set('Authorization', `Bearer ${managerToken}`)
        .send({ callSessionId: 'sess_peer_assigned', role: 'OBSERVER' });
      expect(managerRes.status).toBe(403);

      currentAuthUser = {
        id: 'admin_1',
        role: 'ADMIN',
        tenantId: 'tenant_1',
        isActive: true,
        tokensValidAfter: null,
      };
      const adminToken = jwtService.sign({ sub: 'admin_1', tenantId: 'tenant_1', role: 'ADMIN', type: 'ACCESS' });
      const adminRes = await request(app.getHttpServer())
        .post('/voice/token')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ callSessionId: 'sess_peer_assigned', role: 'OBSERVER' });
      expect(adminRes.status).toBe(201);
      expect(adminRes.body.role).toBe('OBSERVER');

      await app.close();
    });
  });

  describe('4. VoiceService Greeting/Turn Assignment & CallsService Recording Metadata Hardening', () => {
    it('getInitialGreeting preserves general greeting and allows assigned customer/invoice, while denying unassigned customer/invoice', async () => {
      const general = await voiceService.getInitialGreeting(agent1, { callType: 'COLLECTIONS' });
      expect(general.greeting).toContain('Valued Client');

      const byCustomer = await voiceService.getInitialGreeting(agent1, {
        callType: 'COLLECTIONS',
        customerId: 'cust_assigned_case',
      });
      expect(byCustomer.customerName).toBe('Case Assigned Co');

      const byInvoiceOnly = await voiceService.getInitialGreeting(agent1, {
        callType: 'COLLECTIONS',
        invoiceId: 'inv_assigned_case',
      });
      expect(byInvoiceOnly.invoiceNumber).toBe('INV-A1');

      await expect(
        voiceService.getInitialGreeting(agent1, {
          callType: 'COLLECTIONS',
          customerId: 'cust_unassigned',
        }),
      ).rejects.toThrow(ForbiddenException);

      await expect(
        voiceService.getInitialGreeting(agent1, {
          callType: 'COLLECTIONS',
          invoiceId: 'inv_unassigned',
        }),
      ).rejects.toThrow(ForbiddenException);

      await expect(
        voiceService.getInitialGreeting(agent1, {
          callType: 'COLLECTIONS',
          customerId: 'cust_assigned_case',
          invoiceId: 'inv_unassigned',
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it('processTurn without sessionId enforces AGENT assignment before DND mutation, payment promises, or reading customer info', async () => {
      await expect(
        voiceService.processTurn(agent1, {
          customerId: 'cust_unassigned',
          userSpeech: 'Stop calling this number immediately',
          currentStage: 'GREETING_AND_VERIFICATION',
        }),
      ).rejects.toThrow(ForbiddenException);

      await expect(
        voiceService.processTurn(agent1, {
          customerId: 'cust_unassigned',
          userSpeech: 'I will pay tomorrow morning via UPI',
          currentStage: 'NEGOTIATE_DATE',
          extractedData: { agreedAmount: '₹90,000', awaitingConfirmation: false },
        }),
      ).rejects.toThrow(ForbiddenException);

      await expect(
        voiceService.processTurn(agent1, {
          userSpeech: 'Yes I can pay tomorrow',
          currentStage: 'CONFIRM_BALANCE',
          extractedData: { customerId: 'cust_unassigned' },
        }),
      ).rejects.toThrow(ForbiddenException);

      await expect(
        voiceService.processTurn(agent1, {
          invoiceId: 'inv_unassigned',
          userSpeech: 'Hello',
          currentStage: 'GREETING_AND_VERIFICATION',
        }),
      ).rejects.toThrow(ForbiddenException);

      expect(mockPrisma.customer.update).not.toHaveBeenCalled();
      expect(mockPrisma.paymentPromise.create).not.toHaveBeenCalled();
    });

    it('CallsService rejects arbitrary recordingUrl, unpersisted recordingEgressId, non-mcf room names, whitespace callSessionId, and AGENT customer/case reassignment', async () => {
      // 1. Arbitrary recordingUrl rejected on create & update without DB writes
      await expect(
        callsService.create(agent1, {
          customerId: 'cust_assigned_case',
          recordingUrl: 'https://evil.example/foreign.ogg',
        }),
      ).rejects.toThrow(ForbiddenException);

      await expect(
        callsService.update('sess_peer_assigned', agent1, {
          recordingUrl: 'https://evil.example/foreign.ogg',
        }),
      ).rejects.toThrow(ForbiddenException);

      // 2. Unpersisted recordingEgressId rejected on create & update
      await expect(
        callsService.create(agent1, {
          customerId: 'cust_assigned_case',
          recordingEgressId: 'egress_unowned_arbitrary',
        }),
      ).rejects.toThrow(ForbiddenException);

      await expect(
        callsService.update('sess_peer_assigned', agent1, {
          recordingEgressId: 'egress_unowned_arbitrary',
        }),
      ).rejects.toThrow(ForbiddenException);

      // 3. Invalid / non-mcf- room names rejected
      await expect(
        callsService.create(agent1, {
          customerId: 'cust_assigned_case',
          livekitRoom: 'arbitrary-room-name',
        }),
      ).rejects.toThrow(ForbiddenException);

      await expect(
        callsService.create(agent1, {
          customerId: 'cust_assigned_case',
          livekitRoom: '   ',
        }),
      ).rejects.toThrow(BadRequestException);

      await expect(
        callsService.update('sess_peer_assigned', agent1, {
          livekitRoom: 'sip-foreign-room',
        }),
      ).rejects.toThrow(ForbiddenException);

      // 4. Whitespace-only callSessionId rejected across create/findAll/update/findOne
      await expect(
        callsService.create(agent1, {
          callSessionId: '   ',
          customerId: 'cust_assigned_case',
        }),
      ).rejects.toThrow(BadRequestException);

      await expect(
        callsService.findAll(agent1, { callSessionId: '  ' }),
      ).rejects.toThrow(BadRequestException);

      await expect(
        callsService.update('   ', agent1, { duration: 10 }),
      ).rejects.toThrow(BadRequestException);

      // 5. AGENT assigned to BOTH cust_assigned_case and cust_assigned_task still cannot reassign customer/case via update
      await expect(
        callsService.update('sess_peer_assigned', agent1, {
          customerId: 'cust_assigned_task',
        }),
      ).rejects.toThrow(ForbiddenException);

      await expect(
        callsService.update('sess_peer_assigned', agent1, {
          collectionCaseId: 'case_agent2_on_task_cust',
        }),
      ).rejects.toThrow(ForbiddenException);

      expect(mockPrisma.callSession.create).not.toHaveBeenCalled();
      expect(mockPrisma.callSession.update).not.toHaveBeenCalled();
    });

    it('CallsService.validateCallAssociations prevents binding an existing/ended same-tenant livekitRoom to another CallSession while permitting same-session updates', async () => {
      callSessions.push(
        {
          id: 'sess_ended_owned',
          tenantId: 'tenant_1',
          userId: 'agent_1',
          customerId: 'cust_assigned_case',
          collectionCaseId: 'case_agent1',
          livekitRoom: 'mcf-tenant_1-cust_assigned_case-ended1',
          endedAt: new Date(Date.now() - 10_000),
          startedAt: new Date(Date.now() - 60_000),
        },
        {
          id: 'sess_blank_room',
          tenantId: 'tenant_1',
          userId: 'agent_1',
          customerId: 'cust_assigned_case',
          collectionCaseId: 'case_agent1',
          livekitRoom: null,
          endedAt: null,
          startedAt: new Date(),
        },
      );

      // 1. Ended same-tenant session's room cannot be reused in CallsService.create
      await expect(
        callsService.create(agent1, {
          customerId: 'cust_assigned_case',
          livekitRoom: 'mcf-tenant_1-cust_assigned_case-ended1',
        }),
      ).rejects.toThrow(ForbiddenException);

      // 2. Peer user's active same-tenant room cannot be bound into a second session via create
      await expect(
        callsService.create(adminUser, {
          customerId: 'cust_assigned_case',
          livekitRoom: 'mcf-tenant_1-cust_assigned_case-peer1',
        }),
      ).rejects.toThrow(ForbiddenException);

      // 3. Different session with null livekitRoom cannot attach ended session's room via update
      await expect(
        callsService.update('sess_blank_room', agent1, {
          livekitRoom: 'mcf-tenant_1-cust_assigned_case-ended1',
        }),
      ).rejects.toThrow(ForbiddenException);

      expect(mockPrisma.callSession.create).not.toHaveBeenCalled();
      expect(mockPrisma.callSession.update).not.toHaveBeenCalled();

      // 4. Legitimate update on the exact owning session (with its own room) succeeds
      const updated = await callsService.update('sess_ended_owned', agent1, {
        livekitRoom: 'mcf-tenant_1-cust_assigned_case-ended1',
        duration: 180,
      });
      expect(updated.id).toBe('sess_ended_owned');
      expect(updated.duration).toBe(180);
      expect(mockPrisma.callSession.update).toHaveBeenCalledTimes(1);
    });
  });
});
