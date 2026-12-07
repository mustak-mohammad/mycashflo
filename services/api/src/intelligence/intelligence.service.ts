import {
  Injectable,
  Logger,
  NotFoundException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
} from '@nestjs/common';
import * as crypto from 'crypto';
import { PrismaService } from '../prisma/prisma.service.js';
import { AuditLogsService } from '../audit-logs/audit-logs.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import {
  isCollectionCaseActiveStatus,
  isCustomerAssignedToAgent,
} from '../common/agent-assignment.util.js';
import type { AuthUser } from '../auth/current-user.decorator.js';
import {
  ActionRisk,
  ProposalStatus,
  NotificationChannel,
  OutboxJobStatus,
  CasePriority,
  InvoiceStatus,
  ConsentState,
  UserRole,
} from '@prisma/client';
import { IsOptional, IsString, IsBoolean, IsObject, IsIn, MinLength } from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class ExecuteToolDto {
  @ApiProperty({ example: 'get_customer_balance', description: 'Name of the tool to execute' })
  @IsString()
  toolName: string;

  @ApiProperty({ description: 'Tool parameters', example: { customerId: 'cust_123' } })
  @IsObject()
  parameters: Record<string, any>;

  @ApiPropertyOptional({
    description: 'Whether explicit user confirmation is provided for consequential actions',
    default: false,
  })
  @IsOptional()
  @IsBoolean()
  confirmed?: boolean = false;

  @ApiPropertyOptional({ description: 'Optional approved proposal ID to execute directly' })
  @IsOptional()
  @IsString()
  proposalId?: string;
}

export class RejectProposalDto {
  @ApiPropertyOptional({ description: 'Reason for rejecting this proposed action' })
  @IsOptional()
  @IsString()
  reason?: string;
}

export type ReconcileDecision = 'CONFIRMED_SENT' | 'CONFIRMED_NOT_SENT' | 'ABORTED';

export class ReconcileProposalDto {
  @ApiProperty({
    enum: ['CONFIRMED_SENT', 'CONFIRMED_NOT_SENT', 'ABORTED'],
    description: 'Verified operator reconciliation decision after out-of-band / provider inspection',
  })
  @IsIn(['CONFIRMED_SENT', 'CONFIRMED_NOT_SENT', 'ABORTED'])
  decision: ReconcileDecision;

  @ApiProperty({ description: 'Verification notes / evidence explaining the reconciliation decision' })
  @IsString()
  @MinLength(5)
  notes: string;

  @ApiPropertyOptional({ description: 'Optional confirmed provider message ID' })
  @IsOptional()
  @IsString()
  providerMessageId?: string;

  @ApiPropertyOptional({
    description: 'When decision is CONFIRMED_NOT_SENT, safely re-execute once with the original idempotency key',
    default: false,
  })
  @IsOptional()
  @IsBoolean()
  retryAfterConfirmNotSent?: boolean = false;
}

export class IntelligenceChatDto {
  @ApiProperty({ example: 'What is the outstanding balance for Raj Enterprises?' })
  @IsString()
  message: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  customerId?: string;
}

const PRIVILEGED_INTELLIGENCE_ROLES = new Set<string>([
  UserRole.SUPER_ADMIN,
  UserRole.ADMIN,
  UserRole.MANAGER,
]);

const ADMIN_MANAGER_ONLY_TOOLS = new Set<string>([
  'create_customer',
  'customize_dashboard',
]);

const DEFAULT_PROPOSAL_EXECUTION_LEASE_MS = 60_000;

interface ExecutionStateContext {
  proposalId?: string;
  partialWriteCommitted: boolean;
  externalAttempted: boolean;
  notificationId?: string;
  outboxId?: string;
  businessIdempotencyKey?: string;
  providerMessageId?: string | null;
  notificationOutcomeClass?: string;
  notificationFailed?: boolean;
  notificationUncertain?: boolean;
  notificationFailureReason?: string;
  reconciliationMeta?: Record<string, any>;
}

@Injectable()
export class IntelligenceService {
  private readonly logger = new Logger(IntelligenceService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly auditLogs: AuditLogsService,
    private readonly notifications: NotificationsService,
  ) {}

  private getExecutionLeaseMs(): number {
    const raw = Number(process.env.AI_PROPOSAL_LEASE_MS);
    if (Number.isFinite(raw) && raw >= 5_000 && raw <= 300_000) {
      return raw;
    }
    return DEFAULT_PROPOSAL_EXECUTION_LEASE_MS;
  }

  private assertAuthContext(user: AuthUser): { tenantId: string; userId: string; role: string } {
    const tenantId = user?.tenantId?.trim();
    const userId = user?.userId?.trim();
    const role = user?.role;
    if (!tenantId || !userId || !role) {
      throw new ForbiddenException('Access denied: Authenticated user and tenant context required');
    }
    return { tenantId, userId, role };
  }

  private assertPrivilegedRole(user: AuthUser, actionDescription: string): void {
    const { role } = this.assertAuthContext(user);
    if (!PRIVILEGED_INTELLIGENCE_ROLES.has(role)) {
      throw new ForbiddenException(
        `Access denied: Only ADMIN, MANAGER, or SUPER_ADMIN users may ${actionDescription}`,
      );
    }
  }

  private assertProposalApproverSeparation(proposal: any, approverUserId: string): void {
    const proposer = typeof proposal?.proposedBy === 'string' ? proposal.proposedBy.trim() : '';
    if (!proposer || proposer === 'CHOTU_AI') {
      throw new ForbiddenException(
        'Access denied: Legacy or unattributed action proposals without a human proposer cannot be approved or executed',
      );
    }
    if (proposer === approverUserId) {
      throw new ForbiddenException(
        'Access denied: Separation of duties prevents approving your own action proposal',
      );
    }
  }

  private buildBusinessNotificationIdempotencyKey(
    tenantId: string,
    toolName: string,
    params: Record<string, any>,
  ): string {
    if (toolName === 'record_payment_promise') {
      const parsedAmount = Number(params.promisedAmount);
      const amountNorm = Number.isFinite(parsedAmount)
        ? parsedAmount.toFixed(2)
        : String(params.promisedAmount ?? '').trim();
      const parsedDate = params.promisedDate ? new Date(params.promisedDate) : null;
      const dateNorm =
        parsedDate && !Number.isNaN(parsedDate.getTime())
          ? parsedDate.toISOString().slice(0, 10)
          : String(params.promisedDate ?? '').trim();
      const canonical = [
        'ai_ptp',
        tenantId,
        String(params.customerId ?? ''),
        String(params.invoiceId ?? ''),
        amountNorm,
        dateNorm,
        NotificationChannel.WHATSAPP,
      ].join('|');
      return `ai_ptp_${crypto.createHash('sha256').update(canonical).digest('hex').slice(0, 40)}`;
    }

    if (toolName === 'dispute_invoice') {
      const reasonNorm = String(params.reason ?? '')
        .trim()
        .toLowerCase()
        .replace(/\s+/g, ' ');
      const canonical = [
        'ai_dispute',
        tenantId,
        String(params.customerId ?? ''),
        String(params.invoiceId ?? ''),
        reasonNorm,
        NotificationChannel.EMAIL,
      ].join('|');
      return `ai_dispute_${crypto.createHash('sha256').update(canonical).digest('hex').slice(0, 40)}`;
    }

    const rawPayload =
      params.payload && typeof params.payload === 'object' ? { ...params.payload } : {};
    delete rawPayload.idempotencyKey;
    delete rawPayload.proposalId;
    const canonical = JSON.stringify(
      this.canonicalizeJson({
        kind: 'ai_rem',
        tenantId,
        customerId: String(params.customerId ?? ''),
        channel: String(params.channel ?? ''),
        template: String(params.template ?? ''),
        payload: rawPayload,
      }),
    );
    return `ai_rem_${crypto.createHash('sha256').update(canonical).digest('hex').slice(0, 40)}`;
  }

  private async dispatchToolNotification(
    user: AuthUser,
    execCtx: ExecutionStateContext | undefined,
    dispatchDto: {
      customerId: string;
      channel: NotificationChannel;
      template: string;
      payload?: Record<string, any>;
    },
    toolName: string,
  ): Promise<any> {
    if (execCtx) {
      execCtx.externalAttempted = true;
    }

    let notif: any;
    try {
      notif = await this.notifications.dispatch(user, dispatchDto);
    } catch (err: any) {
      if (this.isDeterministicPreSendRejection(err)) {
        if (execCtx) {
          execCtx.externalAttempted = false;
          execCtx.notificationFailed = true;
          execCtx.notificationOutcomeClass = 'CONFIRMED_NOT_SENT';
          execCtx.notificationFailureReason = err.message;
        }
        this.logger.warn(
          JSON.stringify({
            event: 'ai.tool_notification_pre_send_rejected',
            tenantId: user.tenantId,
            userId: user.userId,
            proposalId: execCtx?.proposalId ?? null,
            toolName,
            channel: dispatchDto.channel,
            template: dispatchDto.template,
            reason: err?.message,
          }),
        );
        throw err;
      }

      if (execCtx) {
        execCtx.notificationUncertain = true;
        execCtx.notificationOutcomeClass = 'UNCERTAIN';
        execCtx.outboxId = err?.outboxId ?? execCtx.outboxId;
        execCtx.providerMessageId = err?.providerMessageId ?? execCtx.providerMessageId;
        execCtx.notificationFailureReason = err?.message || 'Ambiguous notification dispatch failure';
      }
      this.logger.error(
        JSON.stringify({
          event: 'ai.tool_notification_dispatch_exception',
          tenantId: user.tenantId,
          userId: user.userId,
          proposalId: execCtx?.proposalId ?? null,
          toolName,
          channel: dispatchDto.channel,
          template: dispatchDto.template,
          outboxId: err?.outboxId ?? null,
          error: err?.message,
        }),
      );
      throw err;
    }

    const notifStatus = notif?.status;
    const outcomeClass: string =
      notif?.outcomeClass ??
      notif?.payload?.outcomeClass ??
      (notifStatus === 'FAILED'
        ? 'CONFIRMED_NOT_SENT'
        : notifStatus === 'SUPPRESSED'
          ? 'CONFIRMED_NOT_SENT'
          : 'SENT');

    if (execCtx) {
      execCtx.notificationId = notif?.id ?? execCtx.notificationId;
      execCtx.outboxId = notif?.outboxId ?? notif?.payload?.outboxId ?? execCtx.outboxId;
      execCtx.providerMessageId =
        notif?.payload?.providerMessageId ?? execCtx.providerMessageId ?? null;
      execCtx.notificationOutcomeClass = outcomeClass;
    }

    if (outcomeClass === 'UNCERTAIN') {
      const reason =
        notif?.failReason ||
        notif?.payload?.failReason ||
        'Notification dispatch completed with UNCERTAIN provider outcome';
      if (execCtx) {
        execCtx.notificationUncertain = true;
        execCtx.notificationFailureReason = reason;
      }
      this.logger.error(
        JSON.stringify({
          event: 'ai.tool_notification_resolved_uncertain',
          tenantId: user.tenantId,
          userId: user.userId,
          proposalId: execCtx?.proposalId ?? null,
          toolName,
          channel: dispatchDto.channel,
          notificationId: notif?.id ?? null,
          outboxId: execCtx?.outboxId ?? null,
          providerMessageId: execCtx?.providerMessageId ?? null,
          reason,
        }),
      );
    } else if (notifStatus === 'FAILED' || notifStatus === 'SUPPRESSED') {
      const reason =
        notif?.failReason ||
        notif?.payload?.failReason ||
        notif?.payload?.suppressionReason ||
        `Notification delivery finished with status '${notifStatus}'`;
      if (execCtx) {
        execCtx.notificationFailed = true;
        execCtx.notificationFailureReason = reason;
      }
      this.logger.warn(
        JSON.stringify({
          event: 'ai.tool_notification_failed',
          tenantId: user.tenantId,
          userId: user.userId,
          proposalId: execCtx?.proposalId ?? null,
          toolName,
          channel: dispatchDto.channel,
          notificationId: notif?.id ?? null,
          outboxId: execCtx?.outboxId ?? null,
          status: notifStatus,
          outcomeClass,
          reason,
        }),
      );
    }

    return notif;
  }

  private canonicalizeJson(value: unknown): unknown {
    if (Array.isArray(value)) {
      return value.map((item) => this.canonicalizeJson(item));
    }
    if (value && typeof value === 'object' && !(value instanceof Date)) {
      const sorted: Record<string, unknown> = {};
      for (const key of Object.keys(value as Record<string, unknown>).sort()) {
        const prop = (value as Record<string, unknown>)[key];
        if (prop !== undefined) {
          sorted[key] = this.canonicalizeJson(prop);
        }
      }
      return sorted;
    }
    if (value instanceof Date) {
      return value.toISOString();
    }
    return value;
  }

  private areParametersEqual(stored: unknown, supplied: unknown): boolean {
    return (
      JSON.stringify(this.canonicalizeJson(stored ?? {})) ===
      JSON.stringify(this.canonicalizeJson(supplied ?? {}))
    );
  }

  private isProposalExpired(proposal: any, now = new Date()): boolean {
    if (!proposal?.expiresAt) {
      return false;
    }
    return new Date(proposal.expiresAt).getTime() <= now.getTime();
  }

  private isDeterministicPreSendRejection(err: unknown): boolean {
    if ((err as any)?.outcomeClass === 'CONFIRMED_NOT_SENT') {
      return true;
    }
    if (!(err instanceof BadRequestException)) {
      return false;
    }
    const msg = (err.message || '').toLowerCase();
    return (
      msg.includes('outreach suppressed') ||
      msg.includes('invalid or missing email') ||
      msg.includes('invalid or missing phone') ||
      msg.includes('do-not-contact')
    );
  }

  /**
   * Catalog of all registered AI Tools with JSON Schema definitions.
   */
  getToolDefinitions() {
    return [
      {
        name: 'get_customer_balance',
        description: 'Fetch current outstanding balance, total overdue amount, and invoice counts for a customer.',
        isConsequential: false,
        riskLevel: ActionRisk.LOW,
        parameters: {
          type: 'object',
          properties: {
            customerId: { type: 'string', description: 'Customer ID' },
          },
          required: ['customerId'],
        },
      },
      {
        name: 'get_overdue_invoices',
        description: 'Retrieve all overdue invoices for a customer with amount, due date, and days overdue.',
        isConsequential: false,
        riskLevel: ActionRisk.LOW,
        parameters: {
          type: 'object',
          properties: {
            customerId: { type: 'string', description: 'Customer ID' },
            minDaysOverdue: { type: 'number', description: 'Optional minimum days overdue' },
          },
          required: ['customerId'],
        },
      },
      {
        name: 'get_customer_summary',
        description: 'Comprehensive 360° overview: customer profile, active cases, call history, payment promises, and notifications.',
        isConsequential: false,
        riskLevel: ActionRisk.LOW,
        parameters: {
          type: 'object',
          properties: {
            customerId: { type: 'string', description: 'Customer ID' },
          },
          required: ['customerId'],
        },
      },
      {
        name: 'create_follow_up_task',
        description: 'Schedule an internal follow-up task for an agent regarding a customer or collection case.',
        isConsequential: false,
        riskLevel: ActionRisk.LOW,
        parameters: {
          type: 'object',
          properties: {
            customerId: { type: 'string', description: 'Customer ID' },
            title: { type: 'string', description: 'Task title' },
            dueDate: { type: 'string', description: 'Due date in ISO format' },
            priority: { type: 'string', enum: ['LOW', 'MEDIUM', 'HIGH', 'URGENT'], description: 'Priority level' },
            description: { type: 'string', description: 'Task description' },
          },
          required: ['customerId', 'title', 'dueDate'],
        },
      },
      {
        name: 'record_payment_promise',
        description: 'Record a formal Promise-to-Pay (PTP) commitment with promised amount, target date, and automatic confirmation notice.',
        isConsequential: true,
        riskLevel: ActionRisk.HIGH,
        parameters: {
          type: 'object',
          properties: {
            customerId: { type: 'string', description: 'Customer ID' },
            invoiceId: { type: 'string', description: 'Invoice ID' },
            promisedAmount: { type: 'number', description: 'Amount committed by customer' },
            promisedDate: { type: 'string', description: 'Date of promised payment in ISO format' },
            notes: { type: 'string', description: 'Additional notes or payment mode' },
          },
          required: ['customerId', 'invoiceId', 'promisedAmount', 'promisedDate'],
        },
      },
      {
        name: 'dispute_invoice',
        description: 'Log an invoice dispute, escalate case priority to HIGH, and send formal dispute acknowledgment to the customer.',
        isConsequential: true,
        riskLevel: ActionRisk.MEDIUM,
        parameters: {
          type: 'object',
          properties: {
            customerId: { type: 'string', description: 'Customer ID' },
            invoiceId: { type: 'string', description: 'Invoice ID under dispute' },
            reason: { type: 'string', description: 'Reason for dispute' },
            notes: { type: 'string', description: 'Additional context' },
          },
          required: ['customerId', 'invoiceId', 'reason'],
        },
      },
      {
        name: 'dispatch_reminder',
        description: 'Dispatch a multi-channel collection reminder (WhatsApp, SMS, or Email) to the customer.',
        isConsequential: true,
        riskLevel: ActionRisk.MEDIUM,
        parameters: {
          type: 'object',
          properties: {
            customerId: { type: 'string', description: 'Customer ID' },
            channel: { type: 'string', enum: ['WHATSAPP', 'EMAIL', 'SMS'], description: 'Channel' },
            template: { type: 'string', description: 'Template identifier' },
            payload: { type: 'object', description: 'Template parameters' },
          },
          required: ['customerId', 'channel', 'template'],
        },
      },
      {
        name: 'record_cease_contact',
        description: 'Record customer cease-contact / do-not-contact (DND) request, stopping further automated outreach calls.',
        isConsequential: false,
        riskLevel: ActionRisk.LOW,
        parameters: {
          type: 'object',
          properties: {
            customerId: { type: 'string', description: 'Customer ID' },
            reason: { type: 'string', description: 'Reason or statement for ceasing contact' },
            channel: { type: 'string', description: 'Channel preference (default ALL)' },
          },
          required: ['customerId'],
        },
      },
      {
        name: 'create_customer',
        description: 'Create a new customer account with name, phone, optional email, company, and tax details. Requires human confirmation.',
        isConsequential: true,
        riskLevel: ActionRisk.MEDIUM,
        parameters: {
          type: 'object',
          properties: {
            name: { type: 'string', description: 'Customer or business name' },
            phone: { type: 'string', description: 'Primary phone number' },
            email: { type: 'string', description: 'Optional email address' },
            company: { type: 'string', description: 'Optional company name' },
            customerReference: { type: 'string', description: 'Optional customer internal code/ref' },
            gstNumber: { type: 'string', description: 'Optional GSTIN / Tax identifier' },
            billingAddress: { type: 'string', description: 'Optional billing address' },
          },
          required: ['name', 'phone'],
        },
      },
      {
        name: 'customize_dashboard',
        description: 'Update and save tenant dashboard preferences (visible/hidden widgets, date range, aging threshold) without modifying financial records.',
        isConsequential: false,
        riskLevel: ActionRisk.LOW,
        parameters: {
          type: 'object',
          properties: {
            hiddenWidgets: {
              type: 'array',
              items: { type: 'string' },
              description: 'List of widget IDs to hide (e.g. aging_breakdown, recent_payments)',
            },
            dateRange: {
              type: 'string',
              enum: ['all', '30d', '90d', 'this_month', 'this_year'],
              description: 'Dashboard date filter',
            },
            agingThreshold: {
              type: 'number',
              description: 'Overdue aging threshold in days (e.g. 15, 30, 45, 60)',
            },
          },
        },
      },
    ];
  }

  private async assertAgentCustomerAccess(
    user: AuthUser,
    customerId?: string | null,
    collectionCaseId?: string | null,
  ): Promise<void> {
    if (user.role !== 'AGENT') {
      return;
    }
    const cleanCustomerId = customerId?.trim() || undefined;
    if (!cleanCustomerId) {
      throw new ForbiddenException(
        'Access denied: AGENT users must specify an assigned customer',
      );
    }
    const assigned = await isCustomerAssignedToAgent(
      this.prisma,
      user.tenantId,
      user.userId,
      cleanCustomerId,
    );
    if (!assigned) {
      throw new ForbiddenException(
        'Access denied: You are not assigned to this customer',
      );
    }
    if (collectionCaseId?.trim()) {
      const colCase = await this.prisma.collectionCase?.findFirst?.({
        where: { id: collectionCaseId.trim(), tenantId: user.tenantId },
      });
      if (colCase && colCase.assignedTo !== user.userId) {
        throw new ForbiddenException(
          'Access denied: Collection case is not assigned to you',
        );
      }
      if (
        colCase &&
        colCase.status !== undefined &&
        !isCollectionCaseActiveStatus(colCase.status)
      ) {
        throw new ForbiddenException(
          'Access denied: Collection case is not active',
        );
      }
    }
  }

  /**
   * Tool Execution Router with Server-Controlled Proposal Authorization.
   * Client `confirmed: true` cannot authorize consequential tools without a valid server-approved proposal.
   */
  async executeTool(user: AuthUser, dto: ExecuteToolDto) {
    const { toolName, parameters, confirmed, proposalId } = dto;
    const { tenantId, userId } = this.assertAuthContext(user);

    const tools = this.getToolDefinitions();
    const toolDef = tools.find((t) => t.name === toolName);

    if (!toolDef) {
      throw new BadRequestException(`Unknown AI tool: '${toolName}'`);
    }

    if (ADMIN_MANAGER_ONLY_TOOLS.has(toolName)) {
      this.assertPrivilegedRole(
        user,
        toolName === 'create_customer'
          ? 'create customer records'
          : 'customize tenant dashboard preferences',
      );
    }

    const customerScopedTools = new Set([
      'get_customer_balance',
      'get_overdue_invoices',
      'get_customer_summary',
      'create_follow_up_task',
      'record_payment_promise',
      'dispute_invoice',
      'dispatch_reminder',
      'record_cease_contact',
    ]);
    if (customerScopedTools.has(toolName)) {
      await this.assertAgentCustomerAccess(
        user,
        typeof parameters?.customerId === 'string' ? parameters.customerId : undefined,
        typeof parameters?.collectionCaseId === 'string'
          ? parameters.collectionCaseId
          : undefined,
      );
    }

    if (toolDef.isConsequential) {
      if (proposalId !== undefined) {
        const cleanProposalId = proposalId.trim();
        if (!cleanProposalId) {
          throw new BadRequestException('Invalid proposalId');
        }
        this.assertPrivilegedRole(user, 'execute approved AI action proposals');

        const proposal = await this.prisma.actionProposal.findFirst({
          where: { id: cleanProposalId, tenantId },
        });
        if (!proposal) {
          throw new NotFoundException('Action proposal not found in current tenant');
        }
        if (proposal.toolName !== toolName) {
          throw new ForbiddenException('Access denied: Proposal toolName does not match request');
        }
        if (!this.areParametersEqual(proposal.parameters, parameters)) {
          throw new ForbiddenException(
            'Access denied: Proposal parameters cannot be modified after creation',
          );
        }
        if (this.isProposalExpired(proposal)) {
          throw new BadRequestException('Action proposal has expired and cannot be executed');
        }
        if (proposal.status === ProposalStatus.PENDING) {
          throw new ForbiddenException(
            'Access denied: Action proposal must be approved by an authorized reviewer before execution',
          );
        }
        if (proposal.status !== ProposalStatus.APPROVED) {
          throw new ConflictException(
            `Action proposal is in state '${proposal.status}' and cannot be re-executed`,
          );
        }
        this.assertProposalApproverSeparation(proposal, userId);

        return this.claimAndExecuteApprovedProposal(
          user,
          proposal,
          ProposalStatus.APPROVED,
          true,
        );
      }

      if (confirmed) {
        throw new ForbiddenException(
          'Access denied: Client confirmation cannot authorize consequential AI actions without server-side approval',
        );
      }

      // Generate Human-in-the-Loop Action Proposal (PENDING)
      const summary = this.generateActionSummary(toolName, parameters);

      const proposal = await this.prisma.actionProposal.create({
        data: {
          tenantId,
          toolName,
          actionType: toolName,
          parameters,
          summary,
          riskLevel: toolDef.riskLevel,
          status: ProposalStatus.PENDING,
          proposedBy: userId,
          expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000), // 24 hours expiry
        },
      });

      // Audit log proposal creation
      await this.auditLogs.log({
        tenantId,
        userId,
        action: 'ai.action_proposed',
        entityType: 'ActionProposal',
        entityId: proposal.id,
        metadata: { toolName, riskLevel: toolDef.riskLevel, summary, proposedBy: userId },
      });

      return {
        status: 'REQUIRES_CONFIRMATION',
        toolName,
        proposal,
        message: `Action requires human confirmation (${toolDef.riskLevel} risk): ${summary}`,
      };
    }

    // ── Execute Non-Consequential Tool ───────────────────────────────────────
    const result = await this.dispatchToolImplementation(user, toolName, parameters);

    // Audit log successful tool execution
    await this.auditLogs.log({
      tenantId,
      userId,
      action: 'ai.tool_executed',
      entityType: 'Query',
      metadata: {
        toolName,
        isConsequential: toolDef.isConsequential,
        confirmed: false,
        parameters,
      },
    });

    return {
      status: 'SUCCESS',
      toolName,
      result,
      message: `Tool '${toolName}' executed successfully.`,
    };
  }

  private async dispatchToolImplementation(
    user: AuthUser,
    toolName: string,
    parameters: Record<string, any>,
    execCtx?: ExecutionStateContext,
  ): Promise<any> {
    switch (toolName) {
      case 'get_customer_balance':
        return this.toolGetCustomerBalance(user, parameters.customerId);

      case 'get_overdue_invoices':
        return this.toolGetOverdueInvoices(
          user,
          parameters.customerId,
          parameters.minDaysOverdue,
        );

      case 'get_customer_summary':
        return this.toolGetCustomerSummary(user, parameters.customerId);

      case 'create_follow_up_task':
        return this.toolCreateFollowUpTask(user, parameters);

      case 'record_payment_promise':
        return this.toolRecordPaymentPromise(user, parameters, execCtx);

      case 'dispute_invoice':
        return this.toolDisputeInvoice(user, parameters, execCtx);

      case 'dispatch_reminder':
        return this.toolDispatchReminder(user, parameters, execCtx);

      case 'record_cease_contact':
        return this.toolRecordCeaseContact(user, parameters);

      case 'create_customer':
        return this.toolCreateCustomer(user, parameters);

      case 'customize_dashboard':
        return this.toolCustomizeDashboard(user, parameters);

      default:
        throw new BadRequestException(`Tool implementation missing for '${toolName}'`);
    }
  }

  private async claimAndExecuteApprovedProposal(
    user: AuthUser,
    proposal: any,
    expectedPriorStatus: ProposalStatus,
    auditAsDirectApprovedExecute = false,
    reconciliationMeta?: Record<string, any>,
  ) {
    const { tenantId, userId } = this.assertAuthContext(user);
    const now = new Date();
    const executionLeaseId = `exec_${crypto.randomUUID()}`;
    const leaseExpiresAt = new Date(now.getTime() + this.getExecutionLeaseMs());

    if (typeof this.prisma.actionProposal?.updateMany !== 'function') {
      throw new ConflictException(
        'Action proposal atomic execution claim is unavailable',
      );
    }

    const claim = await this.prisma.actionProposal.updateMany({
      where: {
        id: proposal.id,
        tenantId,
        status: expectedPriorStatus,
        OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
      },
      data: {
        status: ProposalStatus.EXECUTING,
        reviewedBy: proposal.reviewedBy ?? userId,
        executingStartedAt: now,
        leaseExpiresAt,
        claimedBy: executionLeaseId,
        ...(reconciliationMeta ?? {}),
      },
    });

    if (!claim || claim.count !== 1) {
      throw new ConflictException(
        'Action proposal has already been claimed, executed, rejected, or expired',
      );
    }

    const storedParams = (proposal.parameters ?? {}) as Record<string, any>;
    const execCtx: ExecutionStateContext = {
      proposalId: proposal.id,
      partialWriteCommitted: false,
      externalAttempted: false,
      reconciliationMeta,
    };

    try {
      const result = await this.dispatchToolImplementation(
        user,
        proposal.toolName,
        storedParams,
        execCtx,
      );

      const isUncertainOutcome = Boolean(execCtx.notificationUncertain);
      const isFailedNotification =
        !isUncertainOutcome &&
        (Boolean(execCtx.notificationFailed) ||
          (proposal.toolName === 'dispatch_reminder' &&
            (result?.status === 'FAILED' || result?.status === 'SUPPRESSED')));

      const finalStatus = isUncertainOutcome
        ? ProposalStatus.UNCERTAIN
        : isFailedNotification
          ? execCtx.partialWriteCommitted
            ? ProposalStatus.UNCERTAIN
            : ProposalStatus.FAILED
          : ProposalStatus.EXECUTED;

      const failureNote =
        isUncertainOutcome || isFailedNotification
          ? execCtx.notificationFailureReason ||
            result?.failReason ||
            result?.payload?.failReason ||
            result?.payload?.suppressionReason ||
            `Notification delivery finished with status '${result?.status ?? finalStatus}'`
          : undefined;

      const executedAt =
        finalStatus === ProposalStatus.EXECUTED ? new Date() : proposal.executedAt ?? null;

      const persistedResult =
        result && typeof result === 'object' && !Array.isArray(result)
          ? {
              ...result,
              ...(execCtx.outboxId ? { outboxId: execCtx.outboxId } : {}),
              ...(execCtx.businessIdempotencyKey
                ? { businessIdempotencyKey: execCtx.businessIdempotencyKey }
                : {}),
              ...(execCtx.notificationOutcomeClass
                ? { notificationOutcomeClass: execCtx.notificationOutcomeClass }
                : {}),
              ...(execCtx.partialWriteCommitted
                ? { partialWriteCommitted: true }
                : {}),
            }
          : result ?? {};

      const finalizeClaim = await this.prisma.actionProposal.updateMany({
        where: {
          id: proposal.id,
          tenantId,
          status: ProposalStatus.EXECUTING,
          claimedBy: executionLeaseId,
        },
        data: {
          status: finalStatus,
          reviewedBy: proposal.reviewedBy ?? userId,
          executedAt,
          leaseExpiresAt: null,
          claimedBy: null,
          ...(failureNote ? { rejectionReason: failureNote } : {}),
          result: persistedResult,
        },
      });

      if (!finalizeClaim || finalizeClaim.count !== 1) {
        throw new ConflictException(
          'Execution lease was lost or reclaimed before proposal finalization',
        );
      }

      const refreshed = await this.prisma.actionProposal.findFirst({
        where: { id: proposal.id, tenantId },
      });
      const updated =
        refreshed && refreshed.status === finalStatus
          ? refreshed
          : {
              ...proposal,
              status: finalStatus,
              reviewedBy: proposal.reviewedBy ?? userId,
              executedAt,
              leaseExpiresAt: null,
              claimedBy: null,
              ...(reconciliationMeta ?? {}),
              ...(failureNote ? { rejectionReason: failureNote } : {}),
              result: persistedResult,
            };

      const auditAction =
        finalStatus === ProposalStatus.UNCERTAIN
          ? 'ai.action_execution_uncertain'
          : finalStatus === ProposalStatus.FAILED
            ? 'ai.action_execution_failed'
            : 'ai.tool_executed';

      await this.auditLogs.log({
        tenantId,
        userId,
        action: auditAction,
        entityType: 'ConsequentialAction',
        entityId: proposal.id,
        metadata: {
          toolName: proposal.toolName,
          isConsequential: true,
          proposalId: proposal.id,
          finalStatus,
          parameters: storedParams,
          viaApprovedProposal: !auditAsDirectApprovedExecute,
          partialWriteCommitted: execCtx.partialWriteCommitted,
          outboxId: execCtx.outboxId ?? null,
          businessIdempotencyKey: execCtx.businessIdempotencyKey ?? null,
          providerMessageId: execCtx.providerMessageId ?? null,
          notificationOutcomeClass: execCtx.notificationOutcomeClass ?? null,
          ...(failureNote ? { error: failureNote } : {}),
        },
      });

      const execStatus = finalStatus === ProposalStatus.EXECUTED ? 'SUCCESS' : 'ERROR';
      const execMessage =
        finalStatus === ProposalStatus.EXECUTED
          ? `Tool '${proposal.toolName}' executed successfully.`
          : failureNote!;

      if (auditAsDirectApprovedExecute) {
        return {
          status: execStatus,
          toolName: proposal.toolName,
          result: persistedResult,
          proposal: updated,
          message: execMessage,
        };
      }

      return {
        proposal: updated,
        execution: {
          status: execStatus,
          toolName: proposal.toolName,
          result: persistedResult,
          message: execMessage,
        },
      };
    } catch (err: any) {
      const errorMessage = err?.message || 'Proposal execution failed';
      const terminalStatus =
        execCtx.notificationUncertain ||
        execCtx.partialWriteCommitted ||
        (execCtx.externalAttempted && !this.isDeterministicPreSendRejection(err))
          ? ProposalStatus.UNCERTAIN
          : ProposalStatus.FAILED;

      if (terminalStatus === ProposalStatus.UNCERTAIN) {
        this.logger.error(
          JSON.stringify({
            event: 'ai.action_execution_uncertain',
            tenantId,
            userId,
            proposalId: proposal.id,
            toolName: proposal.toolName,
            partialWriteCommitted: execCtx.partialWriteCommitted,
            externalAttempted: execCtx.externalAttempted,
            outboxId: execCtx.outboxId ?? null,
            businessIdempotencyKey: execCtx.businessIdempotencyKey ?? null,
            providerMessageId: execCtx.providerMessageId ?? null,
            error: errorMessage,
          }),
        );
      } else {
        this.logger.warn(
          JSON.stringify({
            event: 'ai.action_execution_failed',
            tenantId,
            userId,
            proposalId: proposal.id,
            toolName: proposal.toolName,
            error: errorMessage,
          }),
        );
      }

      await this.prisma.actionProposal.updateMany({
        where: {
          id: proposal.id,
          tenantId,
          status: ProposalStatus.EXECUTING,
          claimedBy: executionLeaseId,
        },
        data: {
          status: terminalStatus,
          reviewedBy: proposal.reviewedBy ?? userId,
          leaseExpiresAt: null,
          claimedBy: null,
          rejectionReason: errorMessage,
          result: {
            error: errorMessage,
            outcomeStatus: terminalStatus,
            partialWriteCommitted: execCtx.partialWriteCommitted,
            externalAttempted: execCtx.externalAttempted,
            outboxId: execCtx.outboxId ?? null,
            businessIdempotencyKey: execCtx.businessIdempotencyKey ?? null,
            providerMessageId: execCtx.providerMessageId ?? null,
          },
        },
      });

      await this.auditLogs.log({
        tenantId,
        userId,
        action:
          terminalStatus === ProposalStatus.UNCERTAIN
            ? 'ai.action_execution_uncertain'
            : 'ai.action_execution_failed',
        entityType: 'ActionProposal',
        entityId: proposal.id,
        metadata: {
          toolName: proposal.toolName,
          terminalStatus,
          error: errorMessage,
          partialWriteCommitted: execCtx.partialWriteCommitted,
          externalAttempted: execCtx.externalAttempted,
          outboxId: execCtx.outboxId ?? null,
          businessIdempotencyKey: execCtx.businessIdempotencyKey ?? null,
          providerMessageId: execCtx.providerMessageId ?? null,
        },
      });

      if (err?.code === 'P2002') {
        throw new ConflictException(
          'Action proposal conflicted with an existing database record',
        );
      }
      throw err;
    }
  }

  // ── Tool Implementations ───────────────────────────────────────────────────

  private async toolGetCustomerBalance(user: AuthUser, customerId: string) {
    await this.assertAgentCustomerAccess(user, customerId);
    const { tenantId } = user;
    const customer = await this.prisma.customer.findFirst({
      where: { id: customerId, tenantId },
      include: {
        invoices: {
          where: {
            status: { in: [InvoiceStatus.OPEN, InvoiceStatus.OVERDUE, InvoiceStatus.PARTIALLY_PAID] },
            outstanding: { gt: 0 },
          },
        },
      },
    });

    if (!customer) throw new NotFoundException('Customer not found');

    const now = new Date();
    const overdueInvoices = customer.invoices.filter(
      (inv: any) =>
        inv.status !== InvoiceStatus.CANCELLED &&
        inv.status !== InvoiceStatus.PAID &&
        inv.status !== InvoiceStatus.DRAFT &&
        Number(inv.outstanding) > 0 &&
        (inv.status === InvoiceStatus.OVERDUE || new Date(inv.dueDate) < now),
    );
    const overdueAmount = overdueInvoices.reduce((acc, inv) => acc + Number(inv.outstanding), 0);

    return {
      customerId: customer.id,
      customerName: customer.name,
      company: customer.company,
      phone: customer.phone,
      email: customer.email,
      currency: customer.currency,
      outstandingBalance: Number(customer.outstandingBalance),
      totalOverdueAmount: overdueAmount,
      openInvoiceCount: customer.invoices.length,
      overdueInvoiceCount: overdueInvoices.length,
      status: customer.status,
    };
  }

  private async toolGetOverdueInvoices(user: AuthUser, customerId: string, minDaysOverdue = 0) {
    await this.assertAgentCustomerAccess(user, customerId);
    const { tenantId } = user;
    const customer = await this.prisma.customer.findFirst({
      where: { id: customerId, tenantId },
    });
    if (!customer) throw new NotFoundException('Customer not found');

    const now = new Date();
    const invoices = await this.prisma.invoice.findMany({
      where: {
        customerId,
        tenantId,
        status: { in: [InvoiceStatus.OPEN, InvoiceStatus.OVERDUE, InvoiceStatus.PARTIALLY_PAID] },
        outstanding: { gt: 0 },
        OR: [{ status: InvoiceStatus.OVERDUE }, { dueDate: { lt: now } }],
      },
      orderBy: { dueDate: 'asc' },
    });

    const results = invoices
      .map((inv) => {
        const daysOverdue = Math.max(
          1,
          Math.floor((now.getTime() - new Date(inv.dueDate).getTime()) / (1000 * 60 * 60 * 24)),
        );
        return {
          id: inv.id,
          number: inv.number,
          amount: Number(inv.amount),
          outstanding: Number(inv.outstanding),
          currency: inv.currency,
          status: inv.status,
          dueDate: inv.dueDate,
          daysOverdue,
          description: inv.description,
        };
      })
      .filter((inv) => inv.daysOverdue >= minDaysOverdue);

    return {
      customerId,
      customerName: customer.name,
      overdueCount: results.length,
      invoices: results,
    };
  }

  private async toolGetCustomerSummary(user: AuthUser, customerId: string) {
    await this.assertAgentCustomerAccess(user, customerId);
    const { tenantId } = user;
    const [customer, collectionCases, calls, promises, notifications] = await Promise.all([
      this.prisma.customer.findFirst({
        where: { id: customerId, tenantId },
      }),
      this.prisma.collectionCase.findMany({
        where: { customerId, tenantId },
        orderBy: { createdAt: 'desc' },
        take: 3,
        include: { followUpTasks: { where: { done: false } } },
      }),
      this.prisma.callSession.findMany({
        where: { customerId, tenantId },
        orderBy: { startedAt: 'desc' },
        take: 5,
      }),
      this.prisma.paymentPromise.findMany({
        where: { invoice: { customerId, tenantId } },
        orderBy: { promisedDate: 'desc' },
        take: 5,
      }),
      this.prisma.notification.findMany({
        where: { customerId, tenantId },
        orderBy: { createdAt: 'desc' },
        take: 5,
      }),
    ]);

    if (!customer) throw new NotFoundException('Customer not found');

    return {
      customer: {
        id: customer.id,
        name: customer.name,
        email: customer.email,
        phone: customer.phone,
        company: customer.company,
        outstandingBalance: Number(customer.outstandingBalance),
        currency: customer.currency,
      },
      recentCases: collectionCases,
      recentCalls: calls,
      recentPromises: promises,
      recentNotifications: notifications,
    };
  }

  private async toolCreateFollowUpTask(user: AuthUser, params: any) {
    await this.assertAgentCustomerAccess(user, params?.customerId, params?.collectionCaseId);
    const { tenantId, userId } = user;
    const customer = await this.prisma.customer.findFirst({
      where: { id: params.customerId, tenantId },
    });
    if (!customer) throw new NotFoundException('Customer not found');

    if (params.collectionCaseId) {
      const colCase = await this.prisma.collectionCase.findFirst({
        where: { id: params.collectionCaseId, tenantId },
      });
      if (!colCase) throw new NotFoundException('Collection case not found in tenant');
      if (colCase.customerId !== customer.id) {
        throw new BadRequestException('Collection case does not belong to the specified customer');
      }
    }

    const priority = (params.priority as CasePriority) || CasePriority.MEDIUM;
    const task = await this.prisma.followUpTask.create({
      data: {
        customerId: params.customerId,
        collectionCaseId: params.collectionCaseId,
        assignedTo: userId,
        title: params.title,
        description: params.description,
        dueDate: new Date(params.dueDate),
        priority,
        tenantId,
      },
    });

    return task;
  }

  private async toolRecordPaymentPromise(
    user: AuthUser,
    params: any,
    execCtx?: ExecutionStateContext,
  ) {
    await this.assertAgentCustomerAccess(user, params?.customerId);
    const { tenantId, userId } = user;
    const [customer, invoice] = await Promise.all([
      this.prisma.customer.findFirst({ where: { id: params.customerId, tenantId } }),
      this.prisma.invoice.findFirst({ where: { id: params.invoiceId, tenantId } }),
    ]);

    if (!customer) throw new NotFoundException('Customer not found');
    if (!invoice) throw new NotFoundException('Invoice not found');
    if (invoice.customerId && invoice.customerId !== customer.id) {
      throw new BadRequestException('Referenced invoice does not belong to the specified customer');
    }
    if (invoice.status === InvoiceStatus.CANCELLED || invoice.status === InvoiceStatus.PAID) {
      throw new BadRequestException(`Cannot record promise to pay for an invoice with status ${invoice.status}`);
    }

    const businessIdempotencyKey = this.buildBusinessNotificationIdempotencyKey(
      tenantId,
      'record_payment_promise',
      params,
    );
    if (execCtx) {
      execCtx.businessIdempotencyKey = businessIdempotencyKey;
      execCtx.partialWriteCommitted = true;
    }

    const promisedDate = new Date(params.promisedDate);
    let promise: any = null;
    if (typeof (this.prisma.paymentPromise as any)?.findFirst === 'function') {
      promise = await (this.prisma.paymentPromise as any).findFirst({
        where: {
          tenantId,
          invoiceId: invoice.id,
          promisedAmount: params.promisedAmount,
          promisedDate,
        },
      });
    }

    if (!promise) {
      const writePromiseAndTask = async (db: any) => {
        const createdPromise = await db.paymentPromise.create({
          data: {
            invoiceId: invoice.id,
            promisedAmount: params.promisedAmount,
            promisedDate,
            notes: params.notes,
            tenantId,
          },
        });
        await db.followUpTask.create({
          data: {
            customerId: customer.id,
            assignedTo: userId,
            title: `PTP Check: ₹${Number(params.promisedAmount).toLocaleString('en-IN')} for ${invoice.number}`,
            description: `Verify receipt of payment committed by ${customer.name}. Notes: ${params.notes ?? 'None'}`,
            dueDate: promisedDate,
            priority: CasePriority.HIGH,
            tenantId,
          },
        });
        return createdPromise;
      };

      if (typeof (this.prisma as any).$transaction === 'function') {
        promise = await (this.prisma as any).$transaction(writePromiseAndTask);
      } else {
        promise = await writePromiseAndTask(this.prisma);
      }
    }

    // Dispatch PTP confirmation notification using stable business idempotency key (NO silent catch)
    const notification = await this.dispatchToolNotification(
      user,
      execCtx,
      {
        customerId: customer.id,
        channel: NotificationChannel.WHATSAPP,
        template: 'PTP_CONFIRMATION',
        payload: {
          invoiceId: invoice.id,
          invoiceNumber: invoice.number,
          promisedAmount: params.promisedAmount,
          promisedDate: params.promisedDate,
          idempotencyKey: businessIdempotencyKey,
        },
      },
      'record_payment_promise',
    );

    return {
      paymentPromise: promise,
      notification,
      status: notification?.status,
      failReason: notification?.failReason ?? notification?.payload?.failReason,
      message: `Recorded Promise-to-Pay of ₹${Number(params.promisedAmount).toLocaleString('en-IN')} due ${promisedDate.toLocaleDateString('en-IN')}`,
    };
  }

  private async toolDisputeInvoice(
    user: AuthUser,
    params: any,
    execCtx?: ExecutionStateContext,
  ) {
    await this.assertAgentCustomerAccess(user, params?.customerId);
    const { tenantId } = user;
    const [customer, invoice] = await Promise.all([
      this.prisma.customer.findFirst({ where: { id: params.customerId, tenantId } }),
      this.prisma.invoice.findFirst({ where: { id: params.invoiceId, tenantId } }),
    ]);

    if (!customer) throw new NotFoundException('Customer not found');
    if (!invoice) throw new NotFoundException('Invoice not found');
    if (invoice.customerId && invoice.customerId !== customer.id) {
      throw new BadRequestException('Referenced invoice does not belong to the specified customer');
    }
    if (invoice.status === InvoiceStatus.CANCELLED || invoice.status === InvoiceStatus.PAID) {
      throw new BadRequestException(`Cannot dispute an invoice with status ${invoice.status}`);
    }

    const businessIdempotencyKey = this.buildBusinessNotificationIdempotencyKey(
      tenantId,
      'dispute_invoice',
      params,
    );
    if (execCtx) {
      execCtx.businessIdempotencyKey = businessIdempotencyKey;
      execCtx.partialWriteCommitted = true;
    }

    // Create or update collection case for dispute idempotently
    let colCase = await this.prisma.collectionCase.findFirst({
      where: { invoiceId: invoice.id, tenantId },
    });

    const disputeMarker = `[DISPUTE LOGGED]: ${params.reason}`;
    if (colCase) {
      const existingNotes = colCase.notes ?? '';
      if (!existingNotes.includes(disputeMarker)) {
        colCase = await this.prisma.collectionCase.update({
          where: { id: colCase.id },
          data: {
            priority: CasePriority.HIGH,
            notes: `${disputeMarker}. ${params.notes ?? ''}\nPrevious notes: ${existingNotes}`,
          },
        });
      }
    } else {
      colCase = await this.prisma.collectionCase.create({
        data: {
          customerId: customer.id,
          invoiceId: invoice.id,
          priority: CasePriority.HIGH,
          notes: `${disputeMarker}. ${params.notes ?? ''}`,
          tenantId,
        },
      });
    }

    // Dispatch dispute acknowledgment notification using stable business idempotency key (NO silent catch)
    const notification = await this.dispatchToolNotification(
      user,
      execCtx,
      {
        customerId: customer.id,
        channel: NotificationChannel.EMAIL,
        template: 'DISPUTE_ACKNOWLEDGMENT',
        payload: {
          invoiceId: invoice.id,
          invoiceNumber: invoice.number,
          reason: params.reason,
          idempotencyKey: businessIdempotencyKey,
        },
      },
      'dispute_invoice',
    );

    return {
      collectionCase: colCase,
      notification,
      status: notification?.status,
      failReason: notification?.failReason ?? notification?.payload?.failReason,
      message: `Dispute logged for invoice ${invoice.number}: "${params.reason}"`,
    };
  }

  private async toolDispatchReminder(
    user: AuthUser,
    params: any,
    execCtx?: ExecutionStateContext,
  ) {
    await this.assertAgentCustomerAccess(user, params?.customerId);
    const customer = await this.prisma.customer.findFirst({
      where: { id: params.customerId, tenantId: user.tenantId },
    });
    if (!customer) {
      throw new NotFoundException('Customer not found');
    }
    if (customer?.notes?.includes('DND:NO_CONTACT')) {
      throw new BadRequestException('Outreach suppressed: Customer has an active Do-Not-Contact (cease-contact) preference');
    }

    const businessIdempotencyKey = this.buildBusinessNotificationIdempotencyKey(
      user.tenantId,
      'dispatch_reminder',
      params,
    );
    if (execCtx) {
      execCtx.businessIdempotencyKey = businessIdempotencyKey;
    }

    return this.dispatchToolNotification(
      user,
      execCtx,
      {
        customerId: params.customerId,
        channel: params.channel,
        template: params.template,
        payload: {
          ...(params.payload ?? {}),
          idempotencyKey: businessIdempotencyKey,
        },
      },
      'dispatch_reminder',
    );
  }

  private async toolRecordCeaseContact(user: AuthUser, params: any) {
    if (!params.customerId) {
      throw new BadRequestException('customerId is required to record cease contact');
    }
    await this.assertAgentCustomerAccess(user, params.customerId);
    const { tenantId, userId } = user;

    const customer = await this.prisma.customer.findFirst({
      where: { id: params.customerId, tenantId },
    });

    if (!customer) {
      throw new NotFoundException('Customer not found in tenant');
    }

    const timestamp = new Date().toISOString();
    const reasonText = params.reason ? `: ${params.reason}` : '';
    const dndTag = `[DND:NO_CONTACT${reasonText} - Recorded on ${timestamp}]`;
    const updatedNotes = customer.notes ? `${dndTag}\n${customer.notes}` : dndTag;

    const channel = (params.channel || 'ALL').toUpperCase();
    const consentUpdate: any = {};
    const now = new Date();
    if (channel === 'WHATSAPP' || channel === 'ALL') {
      consentUpdate.whatsappConsent = ConsentState.OPTED_OUT;
      consentUpdate.whatsappConsentAt = now;
      consentUpdate.whatsappConsentSource = 'CHOTU_CEASE_CONTACT';
    }
    if (channel === 'EMAIL' || channel === 'ALL') {
      consentUpdate.emailConsent = ConsentState.OPTED_OUT;
      consentUpdate.emailConsentAt = now;
      consentUpdate.emailConsentSource = 'CHOTU_CEASE_CONTACT';
    }
    if (channel === 'SMS' || channel === 'ALL') {
      consentUpdate.smsConsent = ConsentState.OPTED_OUT;
      consentUpdate.smsConsentAt = now;
      consentUpdate.smsConsentSource = 'CHOTU_CEASE_CONTACT';
    }

    const updatedCustomer = await this.prisma.customer.update({
      where: { id: customer.id },
      data: {
        notes: updatedNotes,
        ...consentUpdate,
      },
    });

    await this.auditLogs.log({
      tenantId,
      userId,
      action: 'customer.cease_contact_recorded',
      entityType: 'Customer',
      entityId: customer.id,
      metadata: {
        reason: params.reason || 'Cease contact requested',
        recordedAt: timestamp,
        channel: params.channel || 'ALL',
      },
    });

    return {
      success: true,
      customerId: customer.id,
      dndActive: true,
      contactPreference: 'NO_CONTACT',
      recordedAt: timestamp,
      notes: updatedCustomer.notes,
    };
  }

  private async toolCreateCustomer(user: AuthUser, params: any) {
    this.assertPrivilegedRole(user, 'create customer records');
    const { tenantId, userId } = this.assertAuthContext(user);
    if (!params.name || typeof params.name !== 'string' || !params.name.trim()) {
      throw new BadRequestException('Customer name is required');
    }
    if (!params.phone || typeof params.phone !== 'string' || !params.phone.trim()) {
      throw new BadRequestException('Customer phone number is required');
    }

    const trimmedName = params.name.trim();
    const trimmedPhone = params.phone.trim();
    const trimmedEmail =
      params.email && typeof params.email === 'string' ? params.email.trim() : '';
    const trimmedReference =
      params.customerReference && typeof params.customerReference === 'string'
        ? params.customerReference.trim()
        : undefined;
    const notes = trimmedReference ? `[Ref: ${trimmedReference}]` : undefined;

    // Check duplicate phone or email in this tenant
    const existing = await this.prisma.customer.findFirst({
      where: {
        tenantId,
        OR: [
          { phone: trimmedPhone },
          ...(trimmedEmail ? [{ email: trimmedEmail }] : []),
        ],
      },
    });

    if (existing) {
      throw new BadRequestException(
        `A customer with phone '${trimmedPhone}'${trimmedEmail ? ` or email '${trimmedEmail}'` : ''} already exists in this tenant`,
      );
    }

    const customer = await this.prisma.customer.create({
      data: {
        name: trimmedName,
        phone: trimmedPhone,
        email: trimmedEmail,
        company: params.company && typeof params.company === 'string' ? params.company.trim() : null,
        notes,
        gstNumber: params.gstNumber && typeof params.gstNumber === 'string' ? params.gstNumber.trim().toUpperCase() : null,
        billingAddress: params.billingAddress && typeof params.billingAddress === 'string' ? params.billingAddress.trim() : null,
        outstandingBalance: 0,
        currency: 'INR',
        status: 'ACTIVE',
        tenantId,
      },
    });

    await this.auditLogs.log({
      tenantId,
      userId,
      action: 'ai.customer_created',
      entityType: 'Customer',
      entityId: customer.id,
      metadata: {
        customerId: customer.id,
        name: customer.name,
        phone: customer.phone,
        email: customer.email,
        company: customer.company,
        customerReference: trimmedReference,
      },
    });

    return {
      customer,
      message: `Customer "${customer.name}" created successfully.`,
    };
  }

  private async toolCustomizeDashboard(user: AuthUser, params: any) {
    this.assertPrivilegedRole(user, 'customize tenant dashboard preferences');
    const { tenantId, userId } = this.assertAuthContext(user);

    // Financial records are strictly read-only and will NEVER be touched by dashboard customization
    const existingConfig = await this.prisma.integrationConfig.findFirst({
      where: { tenantId, provider: 'DASHBOARD_PREFERENCES' },
    });

    const currentConfig = (existingConfig?.config as any) || {};
    const updatedPreferences = {
      hiddenWidgets: params.hiddenWidgets !== undefined ? params.hiddenWidgets : (currentConfig.hiddenWidgets || []),
      dateRange: params.dateRange || currentConfig.dateRange || 'all',
      agingThreshold: params.agingThreshold !== undefined ? Number(params.agingThreshold) : (currentConfig.agingThreshold || 30),
      customPreferences: params.customPreferences || currentConfig.customPreferences || {},
      updatedAt: new Date().toISOString(),
    };

    let configRecord;
    if (existingConfig) {
      configRecord = await this.prisma.integrationConfig.update({
        where: { id: existingConfig.id },
        data: { config: updatedPreferences },
      });
    } else {
      configRecord = await this.prisma.integrationConfig.create({
        data: {
          tenantId,
          provider: 'DASHBOARD_PREFERENCES',
          config: updatedPreferences,
          isActive: true,
        },
      });
    }

    await this.auditLogs.log({
      tenantId,
      userId,
      action: 'ai.dashboard_customized',
      entityType: 'IntegrationConfig',
      entityId: configRecord.id,
      metadata: { preferences: updatedPreferences },
    });

    return {
      preferences: updatedPreferences,
      message: 'Dashboard preferences updated successfully without modifying financial records.',
    };
  }

  // ── Action Proposals Management ────────────────────────────────────────────

  async getPendingProposals(user: AuthUser) {
    const { tenantId } = this.assertAuthContext(user);
    this.assertPrivilegedRole(user, 'view pending AI action proposals');
    return this.prisma.actionProposal.findMany({
      where: {
        tenantId,
        status: ProposalStatus.PENDING,
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  async getAllProposals(user: AuthUser) {
    const { tenantId } = this.assertAuthContext(user);
    this.assertPrivilegedRole(user, 'view AI action proposals');
    return this.prisma.actionProposal.findMany({
      where: { tenantId },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
  }

  async approveProposal(id: string, user: AuthUser) {
    const { tenantId, userId } = this.assertAuthContext(user);
    this.assertPrivilegedRole(user, 'approve AI action proposals');
    const cleanId = id?.trim();
    if (!cleanId) {
      throw new BadRequestException('Invalid action proposal ID');
    }

    const proposal = await this.prisma.actionProposal.findFirst({
      where: { id: cleanId, tenantId },
    });

    if (!proposal) {
      throw new NotFoundException('Action proposal not found');
    }

    const toolDef = this.getToolDefinitions().find((t) => t.name === proposal.toolName);
    if (!toolDef) {
      throw new BadRequestException(`Unknown AI tool on proposal: '${proposal.toolName}'`);
    }
    if (ADMIN_MANAGER_ONLY_TOOLS.has(proposal.toolName)) {
      this.assertPrivilegedRole(user, `approve tool '${proposal.toolName}'`);
    }

    this.assertProposalApproverSeparation(proposal, userId);

    if (this.isProposalExpired(proposal)) {
      throw new BadRequestException('Action proposal has expired and cannot be approved');
    }

    if (proposal.status !== ProposalStatus.PENDING) {
      throw new ConflictException(`Proposal is already ${proposal.status}`);
    }

    const outcome = await this.claimAndExecuteApprovedProposal(
      user,
      proposal,
      ProposalStatus.PENDING,
      false,
    );

    await this.auditLogs.log({
      tenantId,
      userId,
      action: 'ai.action_approved_and_executed',
      entityType: 'ActionProposal',
      entityId: proposal.id,
      metadata: {
        toolName: proposal.toolName,
        parameters: proposal.parameters,
        executedBy: userId,
      },
    });

    return outcome;
  }

  async rejectProposal(id: string, user: AuthUser, dto: RejectProposalDto) {
    const { tenantId, userId } = this.assertAuthContext(user);
    this.assertPrivilegedRole(user, 'reject AI action proposals');
    const cleanId = id?.trim();
    if (!cleanId) {
      throw new BadRequestException('Invalid action proposal ID');
    }

    const proposal = await this.prisma.actionProposal.findFirst({
      where: { id: cleanId, tenantId },
    });

    if (!proposal) {
      throw new NotFoundException('Action proposal not found');
    }

    if (proposal.status !== ProposalStatus.PENDING) {
      throw new ConflictException(`Proposal is already ${proposal.status}`);
    }

    const rejectionReason = dto.reason ?? 'Rejected by supervisor';
    if (typeof this.prisma.actionProposal?.updateMany !== 'function') {
      throw new ConflictException('Action proposal rejection update failed');
    }

    const updatedClaim = await this.prisma.actionProposal.updateMany({
      where: {
        id: proposal.id,
        tenantId,
        status: ProposalStatus.PENDING,
      },
      data: {
        status: ProposalStatus.REJECTED,
        reviewedBy: userId,
        rejectionReason,
      },
    });

    if (!updatedClaim || updatedClaim.count !== 1) {
      throw new ConflictException(
        'Action proposal has already been processed or modified concurrently',
      );
    }

    const refreshed = await this.prisma.actionProposal.findFirst({
      where: { id: proposal.id, tenantId },
    });
    const updated =
      refreshed && refreshed.status === ProposalStatus.REJECTED
        ? refreshed
        : {
            ...proposal,
            status: ProposalStatus.REJECTED,
            reviewedBy: userId,
            rejectionReason,
          };

    await this.auditLogs.log({
      tenantId,
      userId,
      action: 'ai.action_rejected',
      entityType: 'ActionProposal',
      entityId: proposal.id,
      metadata: {
        toolName: proposal.toolName,
        reason: dto.reason,
        rejectedBy: userId,
      },
    });

    return updated;
  }

  private isExecutingLeaseStale(proposal: any, now = new Date()): boolean {
    if (!proposal || proposal.status !== ProposalStatus.EXECUTING) {
      return false;
    }
    if (proposal.leaseExpiresAt) {
      return new Date(proposal.leaseExpiresAt).getTime() <= now.getTime();
    }
    const startedOrUpdated = proposal.executingStartedAt ?? proposal.updatedAt;
    if (!startedOrUpdated) {
      return true;
    }
    return new Date(startedOrUpdated).getTime() + this.getExecutionLeaseMs() <= now.getTime();
  }

  async recoverStaleExecutingProposals(tenantId?: string, now = new Date()) {
    if (
      typeof this.prisma.actionProposal?.findMany !== 'function' ||
      typeof this.prisma.actionProposal?.updateMany !== 'function'
    ) {
      return { recoveredCount: 0, recoveredIds: [] as string[] };
    }

    const fallbackCutoff = new Date(now.getTime() - this.getExecutionLeaseMs());
    const candidates =
      (await this.prisma.actionProposal.findMany({
        where: {
          ...(tenantId ? { tenantId } : {}),
          status: ProposalStatus.EXECUTING,
          OR: [
            { leaseExpiresAt: { lte: now } },
            { leaseExpiresAt: null, updatedAt: { lte: fallbackCutoff } },
          ],
        },
      })) ?? [];

    const recoveredIds: string[] = [];
    for (const stale of candidates) {
      if (!this.isExecutingLeaseStale(stale, now)) {
        continue;
      }

      const staleNote =
        'Execution lease expired while EXECUTING (suspected process crash); moved to UNCERTAIN without automatic retry';
      const recoverClaim = await this.prisma.actionProposal.updateMany({
        where: {
          id: stale.id,
          tenantId: stale.tenantId,
          status: ProposalStatus.EXECUTING,
          ...(stale.claimedBy ? { claimedBy: stale.claimedBy } : {}),
        },
        data: {
          status: ProposalStatus.UNCERTAIN,
          leaseExpiresAt: null,
          claimedBy: null,
          rejectionReason: staleNote,
          result: {
            ...(stale.result && typeof stale.result === 'object' ? stale.result : {}),
            outcomeStatus: ProposalStatus.UNCERTAIN,
            staleLeaseRecoveredAt: now.toISOString(),
            priorClaimedBy: stale.claimedBy ?? null,
            priorExecutingStartedAt: stale.executingStartedAt ?? null,
            priorLeaseExpiresAt: stale.leaseExpiresAt ?? null,
          },
        },
      });

      if (recoverClaim && recoverClaim.count === 1) {
        recoveredIds.push(stale.id);
        this.logger.warn(
          JSON.stringify({
            event: 'ai.action_stale_executing_recovered',
            tenantId: stale.tenantId,
            proposalId: stale.id,
            toolName: stale.toolName,
            priorClaimedBy: stale.claimedBy ?? null,
            priorLeaseExpiresAt: stale.leaseExpiresAt ?? null,
          }),
        );
        await this.auditLogs.log({
          tenantId: stale.tenantId,
          userId: 'SYSTEM_RECOVERY',
          action: 'ai.action_stale_executing_recovered',
          entityType: 'ActionProposal',
          entityId: stale.id,
          metadata: {
            toolName: stale.toolName,
            priorStatus: ProposalStatus.EXECUTING,
            newStatus: ProposalStatus.UNCERTAIN,
            priorClaimedBy: stale.claimedBy ?? null,
            priorExecutingStartedAt: stale.executingStartedAt ?? null,
            priorLeaseExpiresAt: stale.leaseExpiresAt ?? null,
          },
        });
      }
    }

    return {
      recoveredCount: recoveredIds.length,
      recoveredIds,
    };
  }

  async recoverStaleExecutingProposalsForUser(user: AuthUser) {
    const { tenantId } = this.assertAuthContext(user);
    this.assertPrivilegedRole(user, 'recover stale executing AI action proposals');
    return this.recoverStaleExecutingProposals(tenantId);
  }

  async reconcileProposal(id: string, user: AuthUser, dto: ReconcileProposalDto) {
    const { tenantId, userId } = this.assertAuthContext(user);
    this.assertPrivilegedRole(user, 'reconcile uncertain AI action proposals');

    const cleanId = id?.trim();
    if (!cleanId) {
      throw new BadRequestException('Invalid action proposal ID');
    }
    if (!dto?.notes || typeof dto.notes !== 'string' || dto.notes.trim().length < 5) {
      throw new BadRequestException('Verification notes (minimum 5 characters) are required');
    }
    const cleanNotes = dto.notes.trim();

    const initialProposal = await this.prisma.actionProposal.findFirst({
      where: { id: cleanId, tenantId },
    });
    if (!initialProposal) {
      throw new NotFoundException('Action proposal not found');
    }
    let proposal: any = initialProposal;

    const toolDef = this.getToolDefinitions().find((t) => t.name === proposal.toolName);
    if (!toolDef) {
      throw new BadRequestException(`Unknown AI tool on proposal: '${proposal.toolName}'`);
    }
    if (ADMIN_MANAGER_ONLY_TOOLS.has(proposal.toolName)) {
      this.assertPrivilegedRole(user, `reconcile tool '${proposal.toolName}'`);
    }

    this.assertProposalApproverSeparation(proposal, userId);

    const now = new Date();
    if (proposal.status === ProposalStatus.EXECUTING) {
      if (!this.isExecutingLeaseStale(proposal, now)) {
        throw new ConflictException(
          'Action proposal is currently executing under an active lease and cannot be declared stale or reconciled',
        );
      }
      await this.recoverStaleExecutingProposals(tenantId, now);
      proposal = await this.prisma.actionProposal.findFirst({
        where: { id: cleanId, tenantId },
      });
      if (!proposal) {
        throw new NotFoundException('Action proposal not found');
      }
    }

    if (proposal.status !== ProposalStatus.UNCERTAIN) {
      throw new ConflictException(
        `Only UNCERTAIN or stale-EXECUTING proposals can be reconciled (current status: '${proposal.status}')`,
      );
    }

    const notificationTools = new Set([
      'dispatch_reminder',
      'record_payment_promise',
      'dispute_invoice',
    ]);
    const businessKey = notificationTools.has(proposal.toolName)
      ? this.buildBusinessNotificationIdempotencyKey(
          tenantId,
          proposal.toolName,
          (proposal.parameters ?? {}) as Record<string, any>,
        )
      : undefined;
    const outboxRepo = (this.prisma as any)?.notificationOutbox;
    const linkedOutbox =
      businessKey && outboxRepo?.findUnique
        ? await outboxRepo.findUnique({
            where: { tenantId_idempotencyKey: { tenantId, idempotencyKey: businessKey } },
          })
        : null;

    if (dto.decision === 'CONFIRMED_SENT') {
      const reconciliationData = {
        status: ProposalStatus.EXECUTED,
        executedAt: proposal.executedAt ?? now,
        reconciledBy: userId,
        reconciledAt: now,
        reconciliationDecision: dto.decision,
        reconciliationNotes: cleanNotes,
        leaseExpiresAt: null,
        claimedBy: null,
        result: {
          ...(proposal.result && typeof proposal.result === 'object' ? proposal.result : {}),
          outcomeStatus: ProposalStatus.EXECUTED,
          reconciledBy: userId,
          reconciledAt: now.toISOString(),
          reconciliationDecision: dto.decision,
          reconciliationNotes: cleanNotes,
          ...(dto.providerMessageId ? { providerMessageId: dto.providerMessageId } : {}),
        },
      };

      const claim = await this.prisma.actionProposal.updateMany({
        where: { id: proposal.id, tenantId, status: ProposalStatus.UNCERTAIN },
        data: reconciliationData,
      });
      if (!claim || claim.count !== 1) {
        throw new ConflictException('Action proposal was already reconciled or modified concurrently');
      }

      if (linkedOutbox && outboxRepo?.updateMany) {
        await outboxRepo.updateMany({
          where: {
            id: linkedOutbox.id,
            tenantId,
            status: { in: [OutboxJobStatus.UNCERTAIN, OutboxJobStatus.DISPATCHING, OutboxJobStatus.FAILED] },
          },
          data: {
            status: OutboxJobStatus.COMPLETED,
            reconciledAt: now,
            reconciliationSource: `OPERATOR:${userId}`,
            completedAt: linkedOutbox.completedAt ?? now,
            ...(dto.providerMessageId ? { providerMessageId: dto.providerMessageId } : {}),
            lastError: null,
          },
        });
      }

      const refreshed = await this.prisma.actionProposal.findFirst({
        where: { id: proposal.id, tenantId },
      });
      const updated =
        refreshed && refreshed.status === ProposalStatus.EXECUTED
          ? refreshed
          : { ...proposal, ...reconciliationData };

      await this.auditLogs.log({
        tenantId,
        userId,
        action: 'ai.action_reconciled',
        entityType: 'ActionProposal',
        entityId: proposal.id,
        metadata: {
          decision: dto.decision,
          notes: cleanNotes,
          providerMessageId: dto.providerMessageId ?? null,
          reconciledBy: userId,
          reconciledAt: now.toISOString(),
          outboxId: linkedOutbox?.id ?? null,
          businessIdempotencyKey: businessKey ?? null,
        },
      });

      return { proposal: updated };
    }

    if (dto.decision === 'ABORTED') {
      const reconciliationData = {
        status: ProposalStatus.REJECTED,
        rejectionReason: cleanNotes,
        reconciledBy: userId,
        reconciledAt: now,
        reconciliationDecision: dto.decision,
        reconciliationNotes: cleanNotes,
        leaseExpiresAt: null,
        claimedBy: null,
      };

      const claim = await this.prisma.actionProposal.updateMany({
        where: { id: proposal.id, tenantId, status: ProposalStatus.UNCERTAIN },
        data: reconciliationData,
      });
      if (!claim || claim.count !== 1) {
        throw new ConflictException('Action proposal was already reconciled or modified concurrently');
      }

      if (linkedOutbox && outboxRepo?.updateMany) {
        await outboxRepo.updateMany({
          where: {
            id: linkedOutbox.id,
            tenantId,
            status: { in: [OutboxJobStatus.UNCERTAIN, OutboxJobStatus.PENDING, OutboxJobStatus.RETRY_WAIT] },
          },
          data: {
            status: OutboxJobStatus.FAILED,
            reconciledAt: now,
            reconciliationSource: `OPERATOR_ABORTED:${userId}`,
            completedAt: now,
            lastError: `ABORTED: ${cleanNotes}`,
          },
        });
      }

      const refreshed = await this.prisma.actionProposal.findFirst({
        where: { id: proposal.id, tenantId },
      });
      const updated =
        refreshed && refreshed.status === ProposalStatus.REJECTED
          ? refreshed
          : { ...proposal, ...reconciliationData };

      await this.auditLogs.log({
        tenantId,
        userId,
        action: 'ai.action_reconciled',
        entityType: 'ActionProposal',
        entityId: proposal.id,
        metadata: {
          decision: dto.decision,
          notes: cleanNotes,
          reconciledBy: userId,
          reconciledAt: now.toISOString(),
          outboxId: linkedOutbox?.id ?? null,
        },
      });

      return { proposal: updated };
    }

    // decision === 'CONFIRMED_NOT_SENT'
    if (linkedOutbox) {
      if (linkedOutbox.status === OutboxJobStatus.COMPLETED) {
        throw new ConflictException(
          'Linked NotificationOutbox record is already COMPLETED; cannot mark CONFIRMED_NOT_SENT',
        );
      }
      if (
        (linkedOutbox.status === OutboxJobStatus.DISPATCHING ||
          linkedOutbox.status === OutboxJobStatus.CLAIMED) &&
        linkedOutbox.leaseExpiresAt &&
        new Date(linkedOutbox.leaseExpiresAt).getTime() > now.getTime()
      ) {
        throw new ConflictException(
          'Linked NotificationOutbox dispatch still holds an active lease',
        );
      }
    }

    const reconciliationMeta = {
      reconciledBy: userId,
      reconciledAt: now,
      reconciliationDecision: dto.decision,
      reconciliationNotes: cleanNotes,
    };

    if (dto.retryAfterConfirmNotSent === true) {
      if (linkedOutbox && outboxRepo?.updateMany) {
        const resetOutbox = await outboxRepo.updateMany({
          where: {
            id: linkedOutbox.id,
            tenantId,
            status: {
              in: [
                OutboxJobStatus.UNCERTAIN,
                OutboxJobStatus.FAILED,
                OutboxJobStatus.DISPATCHING,
                OutboxJobStatus.CLAIMED,
              ],
            },
          },
          data: {
            status: OutboxJobStatus.PENDING,
            reconciledAt: now,
            reconciliationSource: `OPERATOR:${userId}`,
            requeuedAt: now,
            requeuedBy: userId,
            claimedAt: null,
            claimedBy: null,
            leaseToken: null,
            leaseExpiresAt: null,
            completedAt: null,
            lastError: `CONFIRMED_NOT_SENT retry authorized by ${userId}: ${cleanNotes}`,
          },
        });
        if (!resetOutbox || resetOutbox.count !== 1) {
          throw new ConflictException(
            'Unable to requeue linked NotificationOutbox job for CONFIRMED_NOT_SENT retry',
          );
        }
      }

      await this.auditLogs.log({
        tenantId,
        userId,
        action: 'ai.action_reconciled',
        entityType: 'ActionProposal',
        entityId: proposal.id,
        metadata: {
          decision: dto.decision,
          retryAfterConfirmNotSent: true,
          notes: cleanNotes,
          reconciledBy: userId,
          reconciledAt: now.toISOString(),
          outboxId: linkedOutbox?.id ?? null,
          businessIdempotencyKey: businessKey ?? null,
        },
      });

      return this.claimAndExecuteApprovedProposal(
        user,
        proposal,
        ProposalStatus.UNCERTAIN,
        false,
        reconciliationMeta,
      );
    }

    const notSentData = {
      status: ProposalStatus.FAILED,
      rejectionReason: cleanNotes,
      leaseExpiresAt: null,
      claimedBy: null,
      ...reconciliationMeta,
    };

    const claim = await this.prisma.actionProposal.updateMany({
      where: { id: proposal.id, tenantId, status: ProposalStatus.UNCERTAIN },
      data: notSentData,
    });
    if (!claim || claim.count !== 1) {
      throw new ConflictException('Action proposal was already reconciled or modified concurrently');
    }

    if (linkedOutbox && outboxRepo?.updateMany) {
      await outboxRepo.updateMany({
        where: {
          id: linkedOutbox.id,
          tenantId,
          status: { in: [OutboxJobStatus.UNCERTAIN, OutboxJobStatus.DISPATCHING] },
        },
        data: {
          status: OutboxJobStatus.FAILED,
          reconciledAt: now,
          reconciliationSource: `OPERATOR:${userId}`,
          completedAt: now,
          leaseToken: null,
          leaseExpiresAt: null,
          lastError: `CONFIRMED_NOT_SENT: ${cleanNotes}`,
        },
      });
    }

    const refreshed = await this.prisma.actionProposal.findFirst({
      where: { id: proposal.id, tenantId },
    });
    const updated =
      refreshed && refreshed.status === ProposalStatus.FAILED
        ? refreshed
        : { ...proposal, ...notSentData };

    await this.auditLogs.log({
      tenantId,
      userId,
      action: 'ai.action_reconciled',
      entityType: 'ActionProposal',
      entityId: proposal.id,
      metadata: {
        decision: dto.decision,
        retryAfterConfirmNotSent: false,
        notes: cleanNotes,
        reconciledBy: userId,
        reconciledAt: now.toISOString(),
        outboxId: linkedOutbox?.id ?? null,
        businessIdempotencyKey: businessKey ?? null,
      },
    });

    return { proposal: updated };
  }

  // ── Natural Language Collections Assistant ──────────────────────────────────

  async chat(user: AuthUser, dto: IntelligenceChatDto) {
    const { tenantId } = this.assertAuthContext(user);
    const query = dto.message.toLowerCase();

    // 1. Intent recognition & tool routing: Add Customer Action (ADMIN/MANAGER/SUPER_ADMIN only, requires proposal confirmation)
    if (query.includes('add customer') || query.includes('create customer') || query.includes('new customer')) {
      this.assertPrivilegedRole(user, 'propose customer creation');
      const nameMatch = dto.message.match(/(?:add|create|new)\s+customer\s+([A-Za-z0-9\s&.-]+?)(?:\s+with|\s+phone|\s+email|$)/i);
      const phoneMatch = dto.message.match(/phone\s*[:=]?\s*([+0-9\s-]{10,15})/i);
      const emailMatch = dto.message.match(/email\s*[:=]?\s*([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/i);

      const extractedName = nameMatch ? nameMatch[1].trim() : '';
      const extractedPhone = phoneMatch ? phoneMatch[1].trim().replace(/\s+/g, '') : '';
      const extractedEmail = emailMatch ? emailMatch[1].trim() : '';

      if (!extractedName || !extractedPhone) {
        return {
          reply: "To add a new customer, please provide at least the customer's name and phone number (e.g. 'Add customer Acme Corp with phone +919876543210 and email contact@acme.com'). All additions require your explicit review and confirmation before being created.",
          toolCalled: null,
          data: null,
        };
      }

      const proposalResult = await this.executeTool(user, {
        toolName: 'create_customer',
        parameters: {
          name: extractedName,
          phone: extractedPhone,
          email: extractedEmail || undefined,
        },
        confirmed: false,
      });

      return {
        reply: `I have prepared a proposal to add customer "${extractedName}". Because this modifies tenant records, please review and confirm the action below before it takes effect.`,
        toolCalled: 'create_customer',
        actionProposal: proposalResult.proposal,
        requiresConfirmation: true,
        data: proposalResult,
      };
    }

    // 2. Intent recognition & tool routing: Dashboard Customization & Filtering (ADMIN/MANAGER/SUPER_ADMIN only)
    if (
      query.includes('filter dashboard') ||
      query.includes('dashboard filter') ||
      query.includes('aging threshold') ||
      query.includes('hide widget') ||
      query.includes('show widget') ||
      query.includes('customize dashboard')
    ) {
      this.assertPrivilegedRole(user, 'customize tenant dashboard preferences');
      let dateRange: string | undefined;
      if (query.includes('30d') || query.includes('30 days')) dateRange = '30d';
      else if (query.includes('90d') || query.includes('90 days')) dateRange = '90d';
      else if (query.includes('month')) dateRange = 'this_month';
      else if (query.includes('year')) dateRange = 'this_year';
      else if (query.includes('all')) dateRange = 'all';

      let agingThreshold: number | undefined;
      const thresholdMatch = query.match(/(\d+)\s*days?/);
      if (thresholdMatch) {
        agingThreshold = parseInt(thresholdMatch[1], 10);
      }

      const result = await this.executeTool(user, {
        toolName: 'customize_dashboard',
        parameters: {
          dateRange,
          agingThreshold,
        },
        confirmed: false,
      });

      return {
        reply: `Updated dashboard preferences (date filter: ${dateRange || 'default'}, aging threshold: ${agingThreshold || 30} days). No financial records were modified.`,
        toolCalled: 'customize_dashboard',
        data: result.result,
      };
    }

    // 3. Identify customer if not passed explicitly
    let customer: any = null;
    if (dto.customerId) {
      customer = await this.prisma.customer.findFirst({
        where: { id: dto.customerId, tenantId },
      });
    }

    if (!customer) {
      const allCustomers = (await this.prisma.customer.findMany({ where: { tenantId } })) || [];
      customer = allCustomers.find(
        (c: any) =>
          query.includes(c.name.toLowerCase()) ||
          (c.company && query.includes(c.company.toLowerCase())),
      );
    }

    // 4. Customer-specific queries
    if (customer) {
      if (
        query.includes('balance') ||
        query.includes('due') ||
        query.includes('how much') ||
        query.includes('outstanding')
      ) {
        const bal = await this.toolGetCustomerBalance(user, customer.id);
        return {
          reply: `${customer.name} has a total outstanding balance of ₹${bal.outstandingBalance.toLocaleString('en-IN')}, of which ₹${bal.totalOverdueAmount.toLocaleString('en-IN')} is currently overdue across ${bal.overdueInvoiceCount} invoice(s).`,
          toolCalled: 'get_customer_balance',
          data: bal,
        };
      }

      if (query.includes('overdue') || query.includes('invoices')) {
        const overdue = await this.toolGetOverdueInvoices(user, customer.id);
        const invSummary = overdue.invoices
          .map((i) => `• ${i.number}: ₹${i.outstanding.toLocaleString('en-IN')} (${i.daysOverdue} days overdue)`)
          .join('\n');
        return {
          reply: `Found ${overdue.overdueCount} overdue invoice(s) for ${customer.name}:\n${invSummary || 'None!'}`,
          toolCalled: 'get_overdue_invoices',
          data: overdue,
        };
      }

      if (query.includes('summary') || query.includes('profile') || query.includes('history')) {
        const summary = await this.toolGetCustomerSummary(user, customer.id);
        return {
          reply: `Account Summary for ${customer.name}:\nOutstanding: ₹${summary.customer.outstandingBalance.toLocaleString('en-IN')}\nRecent Calls: ${summary.recentCalls.length}\nPromises: ${summary.recentPromises.length}`,
          toolCalled: 'get_customer_summary',
          data: summary,
        };
      }
    }

    // Fallback response with helpful guide
    return {
      reply:
        "I'm Chotu Intelligence. You can ask me to look up customer balances, overdue invoices, account summaries, customize your dashboard view (e.g., 'filter dashboard for 30 days'), or add new customers (e.g., 'Add customer Acme Corp with phone +919876543210').",
      toolCalled: null,
      data: null,
    };
  }

  private generateActionSummary(toolName: string, params: any): string {
    switch (toolName) {
      case 'create_customer':
        return `Add new customer "${params.name}" (Phone: ${params.phone || 'N/A'}, Email: ${params.email || 'N/A'}, Company: ${params.company || 'N/A'})`;

      case 'customize_dashboard':
        return `Update dashboard preferences without modifying financial records (dateRange: ${params.dateRange || 'unchanged'}, agingThreshold: ${params.agingThreshold || 'unchanged'})`;

      case 'record_payment_promise':
        const amount = params.promisedAmount ? `₹${Number(params.promisedAmount).toLocaleString('en-IN')}` : 'unspecified amount';
        const date = params.promisedDate ? new Date(params.promisedDate).toLocaleDateString('en-IN') : 'agreed date';
        return `Record a formal Promise-to-Pay of ${amount} scheduled for ${date} on invoice ${params.invoiceId}`;

      case 'dispute_invoice':
        return `Mark invoice ${params.invoiceId} as Disputed: "${params.reason ?? 'Billing query'}"`;

      case 'dispatch_reminder':
        return `Dispatch ${params.channel} reminder (${params.template}) to customer ${params.customerId}`;

      default:
        return `Execute action '${toolName}' with parameters: ${JSON.stringify(params)}`;
    }
  }
}
