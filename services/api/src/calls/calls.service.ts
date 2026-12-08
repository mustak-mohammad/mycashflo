import { Injectable, NotFoundException, BadRequestException, ForbiddenException, ConflictException, UnauthorizedException, Optional, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { PrismaService } from '../prisma/prisma.service.js';
import { RecorderService } from '../voice/recorder.service.js';
import { AuditLogsService } from '../audit-logs/audit-logs.service.js';
import { IntegrationsService } from '../integrations/integrations.service.js';
import { SipTelephonyAdapter } from '../integrations/adapters/sip-telephony.adapter.js';
import type { TelephonyWebhookContext } from '../integrations/adapters/sip-telephony.adapter.js';
import { SipRequestBuilder } from '../integrations/builders/sip-request.builder.js';
import {
  claimWebhookReplayKey as claimSharedWebhookReplayKey,
  pruneExpiredWebhookReplays,
  DEFAULT_WEBHOOK_REPLAY_TTL_MS,
} from '../common/webhook-replay.util.js';
import { evaluateCustomerConsent } from '../common/consent-policy.js';
import type { AuthUser } from '../auth/current-user.decorator.js';
import {
  getAgentAssignedCustomerIds,
  isCollectionCaseActiveStatus,
  isCustomerAssignedToAgent,
} from '../common/agent-assignment.util.js';
import { IsOptional, IsEnum, IsString, IsNumber, IsObject } from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { CallOutcome, PlaybackTicketScope } from '@prisma/client';

export const PLAYBACK_TICKET_TTL_SECONDS = 60;
export const STREAM_TICKET_MAX_REQUESTS = 100;
export const DOWNLOAD_TICKET_MAX_REQUESTS = 5;
const JWT_SHAPE_REGEX = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

export class CallQueryDto {
  @ApiPropertyOptional({ default: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  page?: number = 1;

  @ApiPropertyOptional({ default: 20 })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  limit?: number = 20;

  @ApiPropertyOptional({ enum: CallOutcome })
  @IsOptional()
  @IsEnum(CallOutcome)
  outcome?: CallOutcome;

  @ApiPropertyOptional({ description: 'Existing CallSession ID created during LiveKit token generation' })
  @IsOptional()
  @IsString()
  callSessionId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  customerId?: string;
}

export class CreateCallDto {
  @ApiPropertyOptional({ description: 'Existing CallSession ID created during LiveKit token generation' })
  @IsOptional()
  @IsString()
  callSessionId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  customerId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  collectionCaseId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  livekitRoom?: string;

  @ApiPropertyOptional({ example: 180 })
  @IsOptional()
  @IsNumber()
  duration?: number;

  @ApiPropertyOptional({ enum: CallOutcome })
  @IsOptional()
  @IsEnum(CallOutcome)
  outcome?: CallOutcome;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  transcript?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  summary?: string;

  @ApiPropertyOptional({ description: 'Final conversation stage reached' })
  @IsOptional()
  @IsString()
  stage?: string;

  @ApiPropertyOptional({ description: 'Structured metadata and summary payload' })
  @IsOptional()
  @IsObject()
  metadata?: Record<string, any>;

  @ApiPropertyOptional({ description: 'LiveKit egress job id for the call recording' })
  @IsOptional()
  @IsString()
  recordingEgressId?: string;

  @ApiPropertyOptional({ description: 'Public URL of the call recording, if already available' })
  @IsOptional()
  @IsString()
  recordingUrl?: string;
}

export class UpdateCallDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  customerId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  collectionCaseId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  livekitRoom?: string;

  @ApiPropertyOptional({ example: 180 })
  @IsOptional()
  @IsNumber()
  duration?: number;

  @ApiPropertyOptional({ enum: CallOutcome })
  @IsOptional()
  @IsEnum(CallOutcome)
  outcome?: CallOutcome;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  transcript?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  summary?: string;

  @ApiPropertyOptional({ description: 'Final conversation stage reached' })
  @IsOptional()
  @IsString()
  stage?: string;

  @ApiPropertyOptional({ description: 'Structured metadata and summary payload' })
  @IsOptional()
  @IsObject()
  metadata?: Record<string, any>;

  @ApiPropertyOptional({ description: 'LiveKit egress job id for the call recording' })
  @IsOptional()
  @IsString()
  recordingEgressId?: string;

  @ApiPropertyOptional({ description: 'Public URL of the call recording, if already available' })
  @IsOptional()
  @IsString()
  recordingUrl?: string;
}

export class InitiateOutboundCallDto {
  @ApiProperty({ description: 'Target Customer ID' })
  @IsString()
  customerId: string;

  @ApiPropertyOptional({ description: 'Optional phone override' })
  @IsOptional()
  @IsString()
  phone?: string;

  @ApiPropertyOptional({ description: 'Associated collection case ID' })
  @IsOptional()
  @IsString()
  collectionCaseId?: string;

  @ApiPropertyOptional({ description: 'Reason for outreach' })
  @IsOptional()
  @IsString()
  reason?: string;
}

export class UpdateCallOutcomeDto {
  @ApiProperty({ enum: CallOutcome })
  @IsEnum(CallOutcome)
  outcome: CallOutcome;

  @ApiPropertyOptional({ description: 'Optional agent notes explaining the outcome update' })
  @IsOptional()
  @IsString()
  notes?: string;
}

export class CreatePlaybackTicketDto {
  @ApiPropertyOptional({ enum: PlaybackTicketScope, default: PlaybackTicketScope.STREAM })
  @IsOptional()
  @IsEnum(PlaybackTicketScope)
  scope?: PlaybackTicketScope = PlaybackTicketScope.STREAM;
}

@Injectable()
export class CallsService {
  private readonly logger = new Logger(CallsService.name);
  private readonly defaultTelephonyAdapter = new SipTelephonyAdapter();
  private readonly processedWebhookKeys = new Map<string, number>();
  private readonly WEBHOOK_REPLAY_TTL_MS = 15 * 60 * 1000;

  constructor(
    private readonly prisma: PrismaService,
    private readonly recorder: RecorderService,
    @Optional() private readonly auditLogs?: AuditLogsService,
    @Optional() private readonly integrations?: IntegrationsService,
    @Optional() private readonly config?: ConfigService,
  ) {}

  getWebhookBaseUrl(): string | undefined {
    return (
      this.config?.get<string>('TELEPHONY_WEBHOOK_BASE_URL') ??
      process.env.TELEPHONY_WEBHOOK_BASE_URL
    );
  }

  private async claimWebhookReplayKey(
    prismaOrTx: any,
    provider: string,
    key: string,
  ): Promise<boolean> {
    if (prismaOrTx.webhookReplay && typeof prismaOrTx.webhookReplay.create === 'function') {
      return claimSharedWebhookReplayKey(
        prismaOrTx,
        provider,
        key,
        DEFAULT_WEBHOOK_REPLAY_TTL_MS,
      );
    }

    // Unit-test fallback when mockPrisma omits webhookReplay
    if (this.hasSeenWebhookReplayKey(key)) {
      return false;
    }
    this.recordWebhookReplayKey(key);
    return true;
  }

  private hasSeenWebhookReplayKey(key: string): boolean {
    const now = Date.now();
    if (this.processedWebhookKeys.size > 1000) {
      for (const [k, ts] of this.processedWebhookKeys.entries()) {
        if (now - ts > this.WEBHOOK_REPLAY_TTL_MS) {
          this.processedWebhookKeys.delete(k);
        }
      }
    }
    const existingTs = this.processedWebhookKeys.get(key);
    if (!existingTs) return false;
    if (now - existingTs > this.WEBHOOK_REPLAY_TTL_MS) {
      this.processedWebhookKeys.delete(key);
      return false;
    }
    return true;
  }

  private recordWebhookReplayKey(key: string): void {
    this.processedWebhookKeys.set(key, Date.now());
  }

  private requireValidSessionId(id?: string): string {
    const cleanId = id?.trim();
    if (!cleanId) {
      throw new BadRequestException('Invalid callSessionId');
    }
    return cleanId;
  }

  private async assertAgentCallAccess(user: AuthUser, call: any): Promise<void> {
    if (user.role !== 'AGENT') {
      return;
    }
    if (!call?.customerId) {
      throw new ForbiddenException(
        'Access denied: AGENT users cannot access call sessions without an assigned customer',
      );
    }
    const assigned = await isCustomerAssignedToAgent(
      this.prisma,
      user.tenantId,
      user.userId,
      call.customerId,
    );
    if (!assigned) {
      throw new ForbiddenException(
        'Access denied: You are not assigned to the customer for this call session',
      );
    }
  }

  async findAll(user: AuthUser, query: CallQueryDto) {
    const { tenantId, role, userId } = user;
    if (query.callSessionId !== undefined && !query.callSessionId.trim()) {
      throw new BadRequestException('Invalid callSessionId');
    }
    const page = query.page ?? 1;
    const limit = Math.min(query.limit ?? 20, 100);
    const skip = (page - 1) * limit;

    let agentFilter: any = {};
    if (role === 'AGENT') {
      const allowedCustomerIds = await getAgentAssignedCustomerIds(this.prisma, tenantId, userId);
      if (query.customerId && !allowedCustomerIds.includes(query.customerId)) {
        throw new ForbiddenException('Access denied: You are not assigned to this customer');
      }
      agentFilter = { customerId: { in: allowedCustomerIds } };
    }

    const where = {
      tenantId,
      ...agentFilter,
      ...(query.outcome ? { outcome: query.outcome } : {}),
      ...(query.customerId ? { customerId: query.customerId } : {}),
    };

    const [data, total] = await Promise.all([
      this.prisma.callSession.findMany({
        where,
        skip,
        take: limit,
        orderBy: { startedAt: 'desc' },
        include: {
          customer: { select: { id: true, name: true, phone: true } },
          agent: { select: { id: true, name: true, email: true } },
          collectionCase: { select: { id: true, status: true, priority: true } },
        },
      }),
      this.prisma.callSession.count({ where }),
    ]);

    return { data, total, page, limit };
  }

  async exportCsv(user: AuthUser, query: CallQueryDto): Promise<string> {
    const { tenantId, role, userId } = user;
    if (query.callSessionId !== undefined && !query.callSessionId.trim()) {
      throw new BadRequestException('Invalid callSessionId');
    }

    let agentFilter: any = {};
    if (role === 'AGENT') {
      const allowedCustomerIds = await getAgentAssignedCustomerIds(this.prisma, tenantId, userId);
      if (query.customerId && !allowedCustomerIds.includes(query.customerId)) {
        throw new ForbiddenException('Access denied: You are not assigned to this customer');
      }
      agentFilter = { customerId: { in: allowedCustomerIds } };
    }

    const where = {
      tenantId,
      ...agentFilter,
      ...(query.outcome ? { outcome: query.outcome } : {}),
      ...(query.customerId ? { customerId: query.customerId } : {}),
    };

    const calls = await this.prisma.callSession.findMany({
      where,
      orderBy: { startedAt: 'desc' },
      include: {
        customer: { select: { name: true, phone: true } },
        agent: { select: { name: true } },
      },
    });

    const escapeCell = (val: any): string => {
      let str = val === null || val === undefined ? '' : String(val);
      // Formula injection defense: prepend apostrophe if string begins with =, +, -, @, \t, \r
      if (/^[=+\-@\t\r]/.test(str)) {
        str = "'" + str;
      }
      if (str.includes('"') || str.includes(',') || str.includes('\n') || str.includes('\r')) {
        return `"${str.replace(/"/g, '""')}"`;
      }
      return str;
    };

    const rows: string[] = [];
    rows.push(['Customer', 'Phone', 'Duration (s)', 'Date & Time', 'Outcome', 'Agent', 'Summary'].join(','));

    for (const call of calls) {
      rows.push(
        [
          call.customer?.name ?? '',
          call.customer?.phone ?? '',
          call.duration ?? '',
          call.startedAt ? call.startedAt.toISOString() : '',
          call.outcome ?? '',
          call.agent?.name ?? 'Chotu AI',
          call.summary ?? '',
        ]
          .map(escapeCell)
          .join(','),
      );
    }

    return rows.join('\r\n');
  }

  async getCallForReport(id: string, user: AuthUser) {
    const cleanId = this.requireValidSessionId(id);
    const call = await this.prisma.callSession.findFirst({
      where: { id: cleanId, tenantId: user.tenantId },
      include: {
        customer: true,
        agent: { select: { name: true, email: true } },
      },
    });
    if (!call) throw new NotFoundException('Call session not found');

    await this.assertAgentCallAccess(user, call);

    const tenant = await this.prisma.tenant.findUnique({
      where: { id: user.tenantId },
      select: { name: true },
    });

    return { call, tenantName: tenant?.name ?? 'myCashflo' };
  }

  async findOne(id: string, user: AuthUser) {
    const cleanId = this.requireValidSessionId(id);
    const call = await this.prisma.callSession.findFirst({
      where: { id: cleanId, tenantId: user.tenantId },
      include: {
        customer: true,
        agent: { select: { id: true, name: true, email: true } },
        collectionCase: true,
      },
    });

    if (!call) throw new NotFoundException('Call session not found');

    await this.assertAgentCallAccess(user, call);

    return call;
  }

  private async validateCallAssociations(
    user: AuthUser,
    dto: {
      customerId?: string;
      collectionCaseId?: string;
      livekitRoom?: string;
      recordingEgressId?: string;
      recordingUrl?: string;
    },
    options?: { requireCustomerForAgent?: boolean; existingSession?: any },
  ): Promise<string | undefined> {
    const { tenantId, userId, role } = user;
    let effectiveCustomerId = dto.customerId?.trim() || undefined;
    const cleanCaseId = dto.collectionCaseId?.trim() || undefined;

    if (dto.customerId !== undefined && !effectiveCustomerId) {
      throw new BadRequestException('Invalid customerId');
    }
    if (dto.collectionCaseId !== undefined && !cleanCaseId) {
      throw new BadRequestException('Invalid collectionCaseId');
    }
    if (dto.recordingUrl !== undefined) {
      throw new ForbiddenException(
        'Access denied: recordingUrl cannot be set directly; use validated recording endpoints',
      );
    }

    if (dto.livekitRoom !== undefined) {
      const cleanRoom = dto.livekitRoom.trim();
      if (!cleanRoom) {
        throw new BadRequestException('Invalid livekitRoom');
      }
      if (!cleanRoom.startsWith('mcf-')) {
        throw new ForbiddenException(
          'Access denied: invalid livekitRoom prefix (must use tenant mcf- room)',
        );
      }
      if (!cleanRoom.startsWith(`mcf-${tenantId}-`)) {
        throw new ForbiddenException('Access denied: livekitRoom belongs to another tenant');
      }
      if (typeof this.prisma.callSession?.findFirst === 'function') {
        const conflictingRoom = await this.prisma.callSession.findFirst({
          where: { livekitRoom: cleanRoom, tenantId: { not: tenantId } },
        });
        if (conflictingRoom) {
          throw new ForbiddenException('Access denied: livekitRoom belongs to another tenant');
        }
        const existingRoomSession = await this.prisma.callSession.findFirst({
          where: { livekitRoom: cleanRoom, tenantId },
        });
        if (
          existingRoomSession &&
          existingRoomSession.id !== options?.existingSession?.id
        ) {
          throw new ForbiddenException(
            'Access denied: livekitRoom is already bound to another call session',
          );
        }
      }
    }

    if (dto.recordingEgressId !== undefined) {
      const cleanEgress = dto.recordingEgressId.trim();
      if (!cleanEgress) {
        throw new BadRequestException('Invalid recordingEgressId');
      }
      if (typeof this.prisma.callSession?.findFirst !== 'function') {
        throw new ForbiddenException(
          'Access denied: recordingEgressId ownership cannot be verified',
        );
      }
      const conflictingEgress = await this.prisma.callSession.findFirst({
        where: { recordingEgressId: cleanEgress, tenantId: { not: tenantId } },
      });
      if (conflictingEgress) {
        throw new ForbiddenException('Access denied: recordingEgressId belongs to another tenant');
      }
      const ownerSession = await this.prisma.callSession.findFirst({
        where: { recordingEgressId: cleanEgress, tenantId },
      });
      if (!ownerSession) {
        throw new ForbiddenException(
          'Access denied: recordingEgressId is not bound to a persisted tenant CallSession',
        );
      }
      if (options?.existingSession && ownerSession.id !== options.existingSession.id) {
        throw new ForbiddenException(
          'Access denied: recordingEgressId belongs to another call session',
        );
      }
      if (!options?.existingSession) {
        throw new ForbiddenException(
          'Access denied: cannot bind persisted recordingEgressId to a new call session',
        );
      }
    }

    if (cleanCaseId) {
      const colCase = await this.prisma.collectionCase.findFirst({
        where: { id: cleanCaseId, tenantId },
      });
      if (!colCase) throw new NotFoundException('Collection case not found in tenant');
      if (effectiveCustomerId && colCase.customerId !== effectiveCustomerId) {
        throw new BadRequestException('Collection case does not belong to the specified customer');
      }
      if (role === 'AGENT' && colCase.assignedTo !== userId) {
        throw new ForbiddenException('Access denied: Collection case is not assigned to you');
      }
      if (
        role === 'AGENT' &&
        colCase.status !== undefined &&
        !isCollectionCaseActiveStatus(colCase.status)
      ) {
        throw new ForbiddenException('Access denied: Collection case is not active');
      }
      effectiveCustomerId = effectiveCustomerId || colCase.customerId;
    }

    if (effectiveCustomerId) {
      const customer = await this.prisma.customer.findFirst({
        where: { id: effectiveCustomerId, tenantId },
      });
      if (!customer) throw new NotFoundException('Customer not found in tenant');
    }

    if (role === 'AGENT') {
      if (options?.requireCustomerForAgent && !effectiveCustomerId) {
        throw new ForbiddenException(
          'AGENT users cannot initiate call sessions without an assigned customer',
        );
      }
      if (effectiveCustomerId) {
        const assigned = await isCustomerAssignedToAgent(
          this.prisma,
          tenantId,
          userId,
          effectiveCustomerId,
        );
        if (!assigned) {
          throw new ForbiddenException(
            'Access denied: You are not assigned to this customer',
          );
        }
      }
    }

    return effectiveCustomerId;
  }

  async create(user: AuthUser, dto: CreateCallDto) {
    if (dto.callSessionId !== undefined) {
      const cleanSessionId = this.requireValidSessionId(dto.callSessionId);
      return this.update(cleanSessionId, user, dto);
    }

    const { tenantId } = user;
    if (dto.livekitRoom !== undefined) {
      const cleanRoom = dto.livekitRoom.trim();
      if (!cleanRoom) {
        throw new BadRequestException('Invalid livekitRoom');
      }
      if (!cleanRoom.startsWith(`mcf-${tenantId}-`)) {
        throw new ForbiddenException(
          cleanRoom.startsWith('mcf-')
            ? 'Access denied: livekitRoom belongs to another tenant'
            : 'Access denied: invalid livekitRoom prefix (must use tenant mcf- room)',
        );
      }
      // Avoid creating a duplicate CallSession if generateToken already opened one for this room and user
      if (typeof this.prisma.callSession?.findFirst === 'function') {
        const existingOpenSession = await this.prisma.callSession.findFirst({
          where: {
            tenantId,
            userId: user.userId,
            livekitRoom: cleanRoom,
            endedAt: null,
          },
        });
        if (existingOpenSession) {
          return this.update(existingOpenSession.id, user, dto);
        }
      }
    }

    const effectiveCustomerId = await this.validateCallAssociations(user, dto, {
      requireCustomerForAgent: true,
    });

    return this.prisma.callSession.create({
      data: {
        customerId: effectiveCustomerId,
        collectionCaseId: dto.collectionCaseId?.trim(),
        userId: user.userId,
        livekitRoom: dto.livekitRoom?.trim(),
        duration: dto.duration,
        outcome: dto.outcome,
        transcript: dto.transcript,
        summary: dto.summary,
        stage: dto.stage,
        metadata: dto.metadata,
        tenantId: user.tenantId,
        endedAt: new Date(),
      },
      include: {
        customer: { select: { id: true, name: true } },
        agent: { select: { id: true, name: true } },
      },
    });
  }

  async update(id: string, user: AuthUser, dto: UpdateCallDto) {
    const cleanId = this.requireValidSessionId(id);
    const { tenantId } = user;
    const existing = await this.prisma.callSession.findFirst({
      where: { id: cleanId, tenantId },
    });
    if (!existing) {
      throw new NotFoundException('Call session not found');
    }
    await this.assertAgentCallAccess(user, existing);

    if (user.role === 'AGENT') {
      if (dto.customerId !== undefined) {
        const nextCustomerId = dto.customerId.trim();
        if (!nextCustomerId) {
          throw new BadRequestException('Invalid customerId');
        }
        if (nextCustomerId !== (existing.customerId ?? '')) {
          throw new ForbiddenException(
            'Access denied: AGENT users cannot reassign customer associations on an existing call session',
          );
        }
      }
      if (dto.collectionCaseId !== undefined) {
        const nextCaseId = dto.collectionCaseId.trim();
        if (!nextCaseId) {
          throw new BadRequestException('Invalid collectionCaseId');
        }
        if (nextCaseId !== (existing.collectionCaseId ?? '')) {
          throw new ForbiddenException(
            'Access denied: AGENT users cannot reassign collection case associations on an existing call session',
          );
        }
      }
    }

    const cleanRoom = dto.livekitRoom?.trim();
    if (cleanRoom && existing.livekitRoom && existing.livekitRoom !== cleanRoom) {
      throw new ForbiddenException('Access denied: cannot reassign call session LiveKit room');
    }

    const effectiveCustomerId = await this.validateCallAssociations(user, dto, {
      requireCustomerForAgent: false,
      existingSession: existing,
    });
    const nextRecordingEgressId = dto.recordingEgressId?.trim() ?? existing.recordingEgressId;
    const nextRecordingStatus =
      existing.recordingStatus === 'AVAILABLE' || existing.recordingStatus === 'RECORDING'
        ? existing.recordingStatus
        : nextRecordingEgressId
          ? 'PROCESSING'
          : existing.recordingStatus;

    return this.prisma.callSession.update({
      where: { id: existing.id },
      data: {
        ...(effectiveCustomerId !== undefined ? { customerId: effectiveCustomerId } : {}),
        ...(dto.collectionCaseId !== undefined ? { collectionCaseId: dto.collectionCaseId.trim() } : {}),
        ...(cleanRoom && !existing.livekitRoom ? { livekitRoom: cleanRoom } : {}),
        ...(dto.duration !== undefined ? { duration: dto.duration } : {}),
        ...(dto.outcome !== undefined ? { outcome: dto.outcome } : {}),
        ...(dto.transcript !== undefined ? { transcript: dto.transcript } : {}),
        ...(dto.summary !== undefined ? { summary: dto.summary } : {}),
        ...(dto.stage !== undefined ? { stage: dto.stage } : {}),
        ...(dto.metadata !== undefined ? { metadata: dto.metadata } : {}),
        ...(dto.recordingEgressId !== undefined
          ? { recordingEgressId: dto.recordingEgressId.trim() }
          : {}),
        ...(nextRecordingStatus !== undefined ? { recordingStatus: nextRecordingStatus } : {}),
        endedAt: existing.endedAt ?? new Date(),
      },
      include: {
        customer: { select: { id: true, name: true } },
        agent: { select: { id: true, name: true } },
      },
    });
  }

  /**
   * Helper to resolve the recordings directory consistently across working directories
   */
  getUploadsDir(tenantId: string): string {
    if (fs.existsSync(path.join(process.cwd(), 'services', 'api', 'uploads'))) {
      return path.join(process.cwd(), 'services', 'api', 'uploads', 'recordings', tenantId);
    }
    return path.join(process.cwd(), 'uploads', 'recordings', tenantId);
  }

  /**
   * Resolve recording file on disk if exists
   */
  async getRecordingFilePath(id: string, user: AuthUser) {
    const cleanId = this.requireValidSessionId(id);
    const call = await this.prisma.callSession.findFirst({
      where: { id: cleanId, tenantId: user.tenantId },
      include: { customer: { select: { name: true } } },
    });
    if (!call) throw new NotFoundException('Call session not found');

    await this.assertAgentCallAccess(user, call);

    const tenantDir = this.getUploadsDir(user.tenantId);
    if (!fs.existsSync(tenantDir)) return null;

    const files = await fs.promises.readdir(tenantDir);
    const targetFile = files.find((f) => f.startsWith(`${cleanId}.`));
    if (!targetFile) return null;

    const filePath = path.join(tenantDir, targetFile);
    const ext = path.extname(targetFile).toLowerCase();
    const mimeType =
      ext === '.webm'
        ? 'audio/webm'
        : ext === '.ogg'
          ? 'audio/ogg'
          : ext === '.mp3'
            ? 'audio/mpeg'
            : ext === '.wav'
              ? 'audio/wav'
              : 'audio/webm';

    return { filePath, mimeType, call };
  }

  /**
   * Save uploaded audio recording buffer to disk and mark CallSession as AVAILABLE
   */
  async saveRecording(id: string, user: AuthUser, buffer: Buffer, mimeType: string = 'audio/webm', duration?: number) {
    const cleanId = this.requireValidSessionId(id);
    const call = await this.prisma.callSession.findFirst({
      where: { id: cleanId, tenantId: user.tenantId },
    });
    if (!call) throw new NotFoundException('Call session not found');

    await this.assertAgentCallAccess(user, call);

    if (!buffer || buffer.length === 0) {
      throw new BadRequestException('Invalid audio upload: recording buffer cannot be empty');
    }

    const tenantDir = this.getUploadsDir(user.tenantId);
    await fs.promises.mkdir(tenantDir, { recursive: true });

    let ext = '.webm';
    if (mimeType.includes('ogg')) ext = '.ogg';
    else if (mimeType.includes('mp3') || mimeType.includes('mpeg')) ext = '.mp3';
    else if (mimeType.includes('wav')) ext = '.wav';

    const filePath = path.join(tenantDir, `${cleanId}${ext}`);
    await fs.promises.writeFile(filePath, buffer);

    const streamUrl = `/api/calls/${cleanId}/recording/stream`;
    const downloadUrl = `/api/calls/${cleanId}/recording/download`;

    // Persist recording metadata in CallSession
    const existingMeta = (call.metadata as Record<string, any>) || {};
    const updatedMeta = {
      ...existingMeta,
      recording: {
        mimeType,
        size: buffer.length,
        duration: duration || call.duration || 0,
        storagePath: `${user.tenantId}/${cleanId}${ext}`,
        uploadedAt: new Date().toISOString(),
      },
    };

    await this.prisma.callSession.update({
      where: { id: cleanId },
      data: {
        recordingUrl: streamUrl,
        recordingStatus: 'AVAILABLE',
        metadata: updatedMeta,
      },
    });

    return {
      status: 'AVAILABLE' as const,
      url: streamUrl,
      streamUrl,
      downloadUrl,
      size: buffer.length,
      fileSize: buffer.length,
      mimeType,
      metadata: {
        ...updatedMeta.recording,
        recording: updatedMeta.recording,
      },
      recording: updatedMeta.recording,
    };
  }

  /**
   * Resolve the recording for a call session. Checks local disk first,
   * then LiveKit egress, and persists the output URL once the recording finishes.
   */
  async resolveRecording(id: string, user: AuthUser) {
    const cleanId = this.requireValidSessionId(id);
    const local = await this.getRecordingFilePath(cleanId, user);
    if (local) {
      const streamUrl = `/api/calls/${cleanId}/recording/stream`;
      const downloadUrl = `/api/calls/${cleanId}/recording/download`;
      if (local.call.recordingStatus !== 'AVAILABLE') {
        await this.prisma.callSession.update({
          where: { id: cleanId },
          data: { recordingStatus: 'AVAILABLE', recordingUrl: streamUrl },
        });
      }
      return {
        status: 'AVAILABLE' as const,
        url: streamUrl,
        streamUrl,
        downloadUrl,
      };
    }

    const call = await this.prisma.callSession.findFirst({
      where: { id: cleanId, tenantId: user.tenantId },
      select: {
        id: true,
        customerId: true,
        userId: true,
        recordingUrl: true,
        recordingStatus: true,
        recordingEgressId: true,
      },
    });
    if (!call) throw new NotFoundException('Call session not found');
    await this.assertAgentCallAccess(user, call);

    if (call.recordingStatus === 'AVAILABLE' && call.recordingUrl) {
      if (call.recordingUrl.includes('/recording/stream')) {
        // Local file does not exist on disk
        return { status: 'NONE' as const };
      }
      return {
        status: 'AVAILABLE' as const,
        url: call.recordingUrl,
        streamUrl: `/api/calls/${cleanId}/recording/stream`,
        downloadUrl: `/api/calls/${cleanId}/recording/download`,
      };
    }
    if (!call.recordingEgressId) {
      return { status: 'NONE' as const };
    }

    if (typeof this.prisma.callSession?.findFirst === 'function') {
      const conflictingEgress = await this.prisma.callSession.findFirst({
        where: { recordingEgressId: call.recordingEgressId, tenantId: { not: user.tenantId } },
      });
      if (conflictingEgress) {
        throw new ForbiddenException('Access denied: recordingEgressId belongs to another tenant');
      }
    }

    const result = await this.recorder.getRecording(call.recordingEgressId);

    if (result.status === 'COMPLETE' && result.url) {
      await this.prisma.callSession.update({
        where: { id: call.id },
        data: { recordingUrl: result.url, recordingStatus: 'AVAILABLE' },
      });
      return {
        status: 'AVAILABLE' as const,
        url: result.url,
        streamUrl: `/api/calls/${cleanId}/recording/stream`,
        downloadUrl: `/api/calls/${cleanId}/recording/download`,
      };
    }
    if (result.status === 'FAILED') {
      await this.prisma.callSession.update({
        where: { id: call.id },
        data: { recordingStatus: 'FAILED' },
      });
      return { status: 'FAILED' as const };
    }
    return { status: 'PROCESSING' as const };
  }

  private hashPlaybackTicket(rawTicket: string): string {
    return crypto.createHash('sha256').update(rawTicket).digest('hex');
  }

  /**
   * Issue a short-lived, opaque, recording- and tenant-bound playback ticket
   * after full Bearer JWT authentication and customer/AGENT authorization.
   */
  async issuePlaybackTicket(
    id: string,
    user: AuthUser,
    scope: PlaybackTicketScope = PlaybackTicketScope.STREAM,
  ) {
    const cleanId = this.requireValidSessionId(id);
    const fileInfo = await this.getRecordingFilePath(cleanId, user);

    if (!fileInfo) {
      const rec = await this.resolveRecording(cleanId, user);
      if (rec.status === 'AVAILABLE' && rec.url && !rec.url.includes('/recording/stream')) {
        return {
          ticket: null,
          scope,
          isExternal: true,
          url: rec.url,
          streamUrl: rec.url,
          downloadUrl: rec.url,
          expiresAt: null,
          expiresInSeconds: null,
          maxRequests: null,
        };
      }
      throw new NotFoundException('No available recording found for this call');
    }

    const rawTicket = crypto.randomBytes(32).toString('base64url');
    const ticketHash = this.hashPlaybackTicket(rawTicket);
    const now = new Date();
    const expiresAt = new Date(now.getTime() + PLAYBACK_TICKET_TTL_SECONDS * 1000);
    const maxRequests =
      scope === PlaybackTicketScope.DOWNLOAD
        ? DOWNLOAD_TICKET_MAX_REQUESTS
        : STREAM_TICKET_MAX_REQUESTS;

    await this.prisma.recordingPlaybackTicket.create({
      data: {
        ticketHash,
        tenantId: user.tenantId,
        callSessionId: cleanId,
        userId: user.userId,
        scope,
        maxRequests,
        expiresAt,
      },
    });

    // Opportunistically prune tickets expired >24h ago so the table stays bounded
    if (typeof this.prisma.recordingPlaybackTicket?.deleteMany === 'function') {
      try {
        const pruneCutoff = new Date(now.getTime() - 24 * 60 * 60 * 1000);
        await this.prisma.recordingPlaybackTicket.deleteMany({
          where: { expiresAt: { lt: pruneCutoff } },
        });
      } catch {
        // Non-fatal cleanup
      }
    }

    const encodedTicket = encodeURIComponent(rawTicket);
    const routeSegment = scope === PlaybackTicketScope.DOWNLOAD ? 'download' : 'stream';
    const scopedUrl = `/api/calls/${cleanId}/recording/${routeSegment}?ticket=${encodedTicket}`;

    return {
      ticket: rawTicket,
      scope,
      isExternal: false,
      url: scopedUrl,
      ...(scope === PlaybackTicketScope.STREAM
        ? { streamUrl: scopedUrl }
        : { downloadUrl: scopedUrl }),
      expiresAt: expiresAt.toISOString(),
      expiresInSeconds: PLAYBACK_TICKET_TTL_SECONDS,
      maxRequests,
    };
  }

  /**
   * Validate an opaque playback ticket, re-check user/tenant/AGENT authorization,
   * and atomically increment its request counter.
   */
  async validatePlaybackTicket(
    id: string,
    rawTicket: string,
    expectedScope: PlaybackTicketScope,
  ): Promise<AuthUser> {
    const cleanId = this.requireValidSessionId(id);
    if (typeof rawTicket !== 'string') {
      throw new UnauthorizedException('Invalid playback ticket');
    }

    const trimmed = rawTicket.trim();
    if (!trimmed || trimmed.length > 512 || /\s/.test(trimmed)) {
      throw new UnauthorizedException('Invalid playback ticket');
    }

    // Explicitly reject JWT-shaped credentials supplied as playback tickets
    if (JWT_SHAPE_REGEX.test(trimmed) || trimmed.startsWith('eyJ')) {
      throw new UnauthorizedException(
        'Invalid playback ticket format: JWT access tokens are not accepted as tickets',
      );
    }

    const ticketHash = this.hashPlaybackTicket(trimmed);
    const ticket = await this.prisma.recordingPlaybackTicket.findUnique({
      where: { ticketHash },
      include: {
        user: {
          select: {
            id: true,
            role: true,
            tenantId: true,
            isActive: true,
            tokensValidAfter: true,
          },
        },
      },
    });

    if (!ticket) {
      throw new UnauthorizedException('Invalid or unknown playback ticket');
    }

    if (ticket.callSessionId !== cleanId) {
      throw new ForbiddenException('Access denied: Playback ticket is bound to another recording');
    }

    if (ticket.scope !== expectedScope) {
      throw new ForbiddenException('Access denied: Playback ticket scope mismatch');
    }

    const now = new Date();
    if (ticket.revokedAt) {
      throw new UnauthorizedException('Playback ticket has been revoked');
    }

    if (ticket.expiresAt.getTime() <= now.getTime()) {
      throw new UnauthorizedException('Playback ticket expired');
    }

    if (!ticket.user || !ticket.user.isActive || ticket.user.tenantId !== ticket.tenantId) {
      throw new UnauthorizedException('User account is inactive or unauthorized');
    }

    if (
      ticket.user.tokensValidAfter &&
      ticket.createdAt.getTime() < ticket.user.tokensValidAfter.getTime()
    ) {
      throw new UnauthorizedException('Playback ticket invalidated by recent session or password change');
    }

    const authUser: AuthUser = {
      userId: ticket.user.id,
      tenantId: ticket.tenantId,
      role: ticket.user.role,
    };

    const call = await this.prisma.callSession.findFirst({
      where: { id: cleanId, tenantId: ticket.tenantId },
      select: { id: true, tenantId: true, customerId: true },
    });
    if (!call) {
      throw new NotFoundException('Call session not found');
    }

    await this.assertAgentCallAccess(authUser, call);

    const scopeLimit =
      expectedScope === PlaybackTicketScope.DOWNLOAD
        ? DOWNLOAD_TICKET_MAX_REQUESTS
        : STREAM_TICKET_MAX_REQUESTS;
    const maxAllowed = Math.min(ticket.maxRequests, scopeLimit);

    const claimed = await this.prisma.recordingPlaybackTicket.updateMany({
      where: {
        id: ticket.id,
        callSessionId: cleanId,
        tenantId: ticket.tenantId,
        scope: expectedScope,
        revokedAt: null,
        expiresAt: { gt: now },
        requestCount: { lt: maxAllowed },
      },
      data: {
        requestCount: { increment: 1 },
        lastUsedAt: now,
      },
    });

    if (!claimed || claimed.count === 0) {
      throw new UnauthorizedException('Playback ticket expired or request limit exceeded');
    }

    return authUser;
  }


  async initiateOutboundCall(user: AuthUser, dto: InitiateOutboundCallDto) {
    const { tenantId, userId } = user;

    // 1. Tenant-isolated Customer Verification
    const customer = await this.prisma.customer.findFirst({
      where: { id: dto.customerId, tenantId },
    });

    if (!customer) {
      throw new NotFoundException('Customer not found in tenant');
    }

    // 1b. Validate collectionCaseId if provided
    if (dto.collectionCaseId) {
      const colCase = await this.prisma.collectionCase.findFirst({
        where: { id: dto.collectionCaseId, tenantId },
      });
      if (!colCase) {
        throw new NotFoundException('Collection case not found in tenant');
      }
      if (colCase.customerId !== customer.id) {
        throw new BadRequestException('Collection case does not belong to the target customer');
      }
      if (user.role === 'AGENT' && colCase.assignedTo !== userId) {
        throw new ForbiddenException('Access denied: Collection case is not assigned to you');
      }
      if (
        user.role === 'AGENT' &&
        colCase.status !== undefined &&
        !isCollectionCaseActiveStatus(colCase.status)
      ) {
        throw new ForbiddenException('Access denied: Collection case is not active');
      }
    }

    if (user.role === 'AGENT') {
      const assigned = await isCustomerAssignedToAgent(this.prisma, tenantId, userId, customer.id);
      if (!assigned) {
        throw new ForbiddenException(
          'Access denied: You are not assigned to this customer for outbound calls',
        );
      }
    }

    // 2. Strict DND / Opt-Out Enforcement & Centralized Consent Policy (Phase 1C.1)
    if (
      (customer.notes &&
        (customer.notes.includes('DND:NO_CONTACT') ||
          customer.notes.includes('NO_CONTACT') ||
          customer.notes.includes('OPT_OUT'))) ||
      (customer as any).preferredChannel === 'NO_CONTACT'
    ) {
      throw new BadRequestException(
        'Outbound call suppressed: Customer has an active Do-Not-Contact (cease-contact) preference',
      );
    }

    const consentEval = evaluateCustomerConsent(customer, 'VOICE');
    if (!consentEval.allowed) {
      throw new BadRequestException(
        `Outbound call suppressed: ${consentEval.reason}`,
      );
    }

    // 3. Indian Mobile Number Pre-Validation
    const rawPhone = dto.phone || customer.phone;
    const phoneValidation = SipRequestBuilder.validateIndianMobileNumber(rawPhone);
    if (!phoneValidation.isValid) {
      throw new BadRequestException(phoneValidation.error);
    }
    const recipientPhone = phoneValidation.value!;

    // 4. 60-Second Duplicate Request Guard (Database-Backed & Multi-Process Safe)
    const DUPLICATE_WINDOW_SECONDS = 60;
    const duplicateWindowStart = new Date(Date.now() - DUPLICATE_WINDOW_SECONDS * 1000);
    const existingRecentCall = await this.prisma.callSession.findFirst({
      where: {
        tenantId,
        customerId: customer.id,
        startedAt: { gte: duplicateWindowStart },
      },
    });

    if (existingRecentCall) {
      throw new ConflictException(
        `Duplicate call request suppressed: An outbound call for customer ${customer.id} was already initiated within the last ${DUPLICATE_WINDOW_SECONDS} seconds (Session ID: ${existingRecentCall.id}).`,
      );
    }

    // 5. Tenant Concurrency Cap (Database-Backed)
    const DEFAULT_MAX_CONCURRENCY = 5;
    const maxConcurrency =
      Number(process.env.TENANT_MAX_CONCURRENT_CALLS) || DEFAULT_MAX_CONCURRENCY;

    const activeCallsCount = await this.prisma.callSession.count({
      where: {
        tenantId,
        endedAt: null,
        startedAt: { gte: new Date(Date.now() - 30 * 60 * 1000) }, // active in last 30m
      },
    });

    if (activeCallsCount >= maxConcurrency) {
      throw new BadRequestException(
        `Tenant outbound call concurrency limit reached (${activeCallsCount}/${maxConcurrency} active calls). Please wait for ongoing calls to complete.`,
      );
    }

    // 6. Tenant Daily Usage Cap (Database-Backed)
    const DEFAULT_MAX_DAILY = 100;
    const maxDaily = Number(process.env.TENANT_MAX_DAILY_CALLS) || DEFAULT_MAX_DAILY;

    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);
    const dailyCallsCount = await this.prisma.callSession.count({
      where: {
        tenantId,
        startedAt: { gte: startOfToday },
      },
    });

    if (dailyCallsCount >= maxDaily) {
      throw new BadRequestException(
        `Tenant daily outbound call limit reached (${dailyCallsCount}/${maxDaily} calls today). Limit resets at midnight.`,
      );
    }

    // 7. Safe Dispatch Execution (Dry-Run / Simulation Adapter)
    const config = this.integrations ? await this.integrations.getRawConfig(tenantId, 'SIP_TELEPHONY') : {};

    const dispatchResult = this.integrations?.telephony
      ? await this.integrations.telephony.initiateCall(
          {
            to: recipientPhone,
            customerId: customer.id,
            customerName: customer.name,
            callReason: dto.reason || 'Payment Follow-up',
            collectionCaseId: dto.collectionCaseId,
          },
          config,
        )
      : {
          callSid: `CA_sim_${Date.now()}`,
          provider: 'SIP_GATEWAY',
          status: 'SIMULATED' as const,
          isSimulated: true,
          notes: 'Outbound telephony is disabled by policy. Simulation session initiated.',
        };

    const session = await this.prisma.callSession.create({
      data: {
        customerId: customer.id,
        userId,
        collectionCaseId: dto.collectionCaseId,
        livekitRoom: `sip-${dispatchResult.callSid}`,
        stage: 'GREETING_AND_VERIFICATION',
        tenantId,
        metadata: {
          callSid: dispatchResult.callSid,
          provider: dispatchResult.provider,
          isSimulated: dispatchResult.isSimulated,
          recipientPhone,
          notes: dispatchResult.notes,
          reason: dto.reason,
        },
      },
    });

    if (this.auditLogs) {
      await this.auditLogs.log({
        tenantId,
        userId,
        action: 'telephony.outbound_initiated',
        entityType: 'CallSession',
        entityId: session.id,
        metadata: {
          callSid: dispatchResult.callSid,
          recipientPhone,
          isSimulated: dispatchResult.isSimulated,
          status: dispatchResult.status,
        },
      });
    }

    return {
      callSid: dispatchResult.callSid,
      provider: dispatchResult.provider,
      status: dispatchResult.status,
      isSimulated: dispatchResult.isSimulated,
      notes: dispatchResult.notes,
      sessionId: session.id,
    };
  }

  async handleTelephonyWebhook(
    provider: string,
    payload: any,
    context?: TelephonyWebhookContext,
  ) {
    const telephonyAdapter = this.integrations?.telephony ?? this.defaultTelephonyAdapter;

    // 1. Validate provider early (throws BadRequestException for unsupported providers)
    const canonicalProvider = telephonyAdapter.normalizeWebhookProvider(provider);

    // 2. Read-only lookup of matching CallSession (if any) to support per-tenant SIP webhook secrets
    const candidateSid =
      payload?.CallSid ||
      payload?.callSid ||
      payload?.room?.name ||
      payload?.egressInfo?.roomName ||
      payload?.id;

    let sessions: any[] = [];
    if (candidateSid && typeof candidateSid === 'string') {
      sessions = await this.prisma.callSession.findMany({
        where: {
          OR: [
            { livekitRoom: `sip-${candidateSid}` },
            { livekitRoom: candidateSid },
            { id: candidateSid },
          ],
        },
        take: 1,
      });
    }

    let tenantSecrets: TelephonyWebhookContext['secrets'] = {
      twilioAuthToken:
        this.config?.get<string>('TWILIO_AUTH_TOKEN') ?? process.env.TWILIO_AUTH_TOKEN,
      livekitApiKey:
        this.config?.get<string>('LIVEKIT_API_KEY') ?? process.env.LIVEKIT_API_KEY,
      livekitWebhookSecret:
        this.config?.get<string>('LIVEKIT_WEBHOOK_SECRET') ??
        this.config?.get<string>('LIVEKIT_API_SECRET') ??
        process.env.LIVEKIT_WEBHOOK_SECRET ??
        process.env.LIVEKIT_API_SECRET,
      exotelToken:
        this.config?.get<string>('EXOTEL_WEBHOOK_TOKEN') ?? process.env.EXOTEL_WEBHOOK_TOKEN,
      webhookSecret:
        this.config?.get<string>('TELEPHONY_WEBHOOK_SECRET') ??
        this.config?.get<string>('SIP_WEBHOOK_SECRET') ??
        process.env.TELEPHONY_WEBHOOK_SECRET ??
        process.env.SIP_WEBHOOK_SECRET,
    };

    if (sessions.length > 0 && this.integrations?.getRawConfig) {
      try {
        const tenantCfg = await this.integrations.getRawConfig(sessions[0].tenantId, 'SIP_TELEPHONY');
        if (tenantCfg && typeof tenantCfg === 'object') {
          tenantSecrets = {
            ...tenantSecrets,
            twilioAuthToken: tenantCfg.authToken || tenantSecrets.twilioAuthToken,
            exotelToken: tenantCfg.webhookSecret || tenantCfg.authToken || tenantSecrets.exotelToken,
            webhookSecret: tenantCfg.webhookSecret || tenantCfg.authToken || tenantSecrets.webhookSecret,
          };
        }
      } catch {
        // Non-fatal; rely on environment-configured secrets
      }
    }

    // 3. Authenticate webhook request BEFORE any replay tracking, DB write, or audit log
    const verified = await telephonyAdapter.verifyWebhookRequest(provider, payload, {
      ...context,
      secrets: {
        ...tenantSecrets,
        ...(context?.secrets || {}),
      },
    });

    const effectivePayload = verified.verifiedPayload ?? payload;
    const callback = telephonyAdapter.parseStatusCallback(effectivePayload);
    if (canonicalProvider === 'LIVEKIT_SIP' && verified.verifiedPayload) {
      const lkEvent = verified.verifiedPayload;
      const roomName = lkEvent?.room?.name || lkEvent?.egressInfo?.roomName;
      if (roomName) {
        callback.callSid = roomName;
      }
      if (lkEvent?.event === 'room_finished') {
        callback.status = 'completed';
      } else if (lkEvent?.event === 'room_started') {
        callback.status = 'in-progress';
      }
    }

    const replayKey = verified.idempotencyKey
      ? `${verified.provider}:id:${verified.idempotencyKey}`
      : `${verified.provider}:fp:${verified.signatureFingerprint}`;

    const runInTransaction = async <T>(work: (tx: any) => Promise<T>): Promise<T> => {
      if (typeof this.prisma.$transaction === 'function') {
        return this.prisma.$transaction(work);
      }
      return work(this.prisma);
    };

    const updatedSession = await runInTransaction(async (tx) => {
      // 4. Atomic shared PostgreSQL replay claim + CallSession update
      const claimed = await this.claimWebhookReplayKey(tx, verified.provider, replayKey);
      if (!claimed) {
        this.logger.warn(`Rejected replayed telephony webhook for provider=${verified.provider}`);
        throw new UnauthorizedException('Duplicate or replayed telephony webhook rejected');
      }

      let targetSessions = sessions;
      if (targetSessions.length === 0 && callback.callSid) {
        targetSessions = await tx.callSession.findMany({
          where: {
            OR: [
              { livekitRoom: `sip-${callback.callSid}` },
              { livekitRoom: callback.callSid },
              { id: callback.callSid },
            ],
          },
          take: 1,
        });
      }

      if (targetSessions.length > 0) {
        const session = targetSessions[0];
        const metadata = (session.metadata as Record<string, any>) || {};
        const updatedMetadata: Record<string, any> = {
          ...metadata,
          carrierStatus: callback.status,
          verifiedProvider: canonicalProvider,
          lastCallbackAt: new Date().toISOString(),
        };

        if (callback.status === 'busy') {
          updatedMetadata.busyAt = new Date().toISOString();
        } else if (callback.status === 'failed') {
          updatedMetadata.failedAt = new Date().toISOString();
        }

        const terminalStatuses = ['completed', 'failed', 'no-answer'];
        const isTerminal = terminalStatuses.includes(callback.status);

        await tx.callSession.update({
          where: { id: session.id },
          data: {
            duration: callback.duration !== undefined ? callback.duration : session.duration,
            endedAt: isTerminal ? (session.endedAt || new Date()) : session.endedAt,
            metadata: updatedMetadata,
          },
        });

        return session;
      }

      return null;
    });

    if (updatedSession && this.auditLogs) {
      await this.auditLogs.log({
        tenantId: updatedSession.tenantId,
        userId: updatedSession.userId,
        action: 'telephony.status_callback',
        entityType: 'CallSession',
        entityId: updatedSession.id,
        metadata: {
          callSid: callback.callSid,
          carrierStatus: callback.status,
          provider: canonicalProvider,
        },
      });
    }

    if (Math.random() < 0.05) {
      pruneExpiredWebhookReplays(this.prisma).catch(() => {});
    }

    return {
      received: true,
      provider: canonicalProvider,
      callSid: callback.callSid,
      status: callback.status,
    };
  }

  /**
   * Update outcome and notes for a call session (preserves audit trail in metadata.outcomeAudit)
   */
  async updateOutcome(id: string, user: AuthUser, dto: UpdateCallOutcomeDto) {
    const cleanId = this.requireValidSessionId(id);
    const call = await this.prisma.callSession.findFirst({
      where: { id: cleanId, tenantId: user.tenantId },
      include: {
        customer: { select: { id: true, name: true, phone: true } },
        agent: { select: { id: true, name: true, email: true } },
      },
    });
    if (!call) throw new NotFoundException('Call session not found');

    await this.assertAgentCallAccess(user, call);

    // Safety rule: Prevent manual override to PROMISE_TO_PAY without explicit note or confirmed commitment
    if (dto.outcome === 'PROMISE_TO_PAY') {
      const metadata = (call.metadata as Record<string, any>) || {};
      const commitmentStatus =
        metadata?.structuredSummary?.paymentCommitment ||
        metadata?.summary?.paymentCommitment ||
        metadata?.extractedData?.commitmentStatus;
      const hasExplicitNote = dto.notes && dto.notes.trim().length >= 5;
      if (commitmentStatus !== 'CONFIRMED' && !hasExplicitNote) {
        throw new BadRequestException(
          'Cannot set outcome to PROMISE_TO_PAY without a confirmed commitment or detailed notes explaining the customer commitment',
        );
      }
    }

    const existingMeta = (call.metadata as Record<string, any>) || {};
    const updatedMeta = {
      ...existingMeta,
      agentNotes: dto.notes ? dto.notes.trim() : existingMeta.agentNotes,
      outcomeAudit: [
        ...(existingMeta.outcomeAudit || []),
        {
          previousOutcome: call.outcome,
          newOutcome: dto.outcome,
          updatedBy: user.userId,
          updatedAt: new Date().toISOString(),
          notes: dto.notes || null,
        },
      ],
    };

    const updated = await this.prisma.callSession.update({
      where: { id: cleanId },
      data: {
        outcome: dto.outcome,
        metadata: updatedMeta,
      },
      include: {
        customer: { select: { id: true, name: true, phone: true } },
        agent: { select: { id: true, name: true, email: true } },
      },
    });

    if (this.auditLogs) {
      await this.auditLogs.log({
        tenantId: user.tenantId,
        userId: user.userId,
        action: 'call.outcome_updated',
        entityType: 'CallSession',
        entityId: cleanId,
        metadata: {
          previousOutcome: call.outcome,
          newOutcome: dto.outcome,
          notes: dto.notes || null,
        },
      });
    }

    return updated;
  }
}

