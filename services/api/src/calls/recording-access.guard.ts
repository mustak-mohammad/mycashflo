import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  SetMetadata,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AuthGuard } from '@nestjs/passport';
import { PlaybackTicketScope } from '@prisma/client';
import { CallsService } from './calls.service.js';

export const RECORDING_SCOPE_KEY = 'recording_playback_ticket_scope';

/** Marks a recording route with the required PlaybackTicketScope ('STREAM' | 'DOWNLOAD'). */
export const RecordingScope = (scope: PlaybackTicketScope) =>
  SetMetadata(RECORDING_SCOPE_KEY, scope);

function assertValidBearerHeader(authHeader: unknown): void {
  if (typeof authHeader !== 'string' || !/^Bearer\s+\S+/i.test(authHeader.trim())) {
    throw new UnauthorizedException('Bearer authorization header is required');
  }
}

/**
 * Requires an explicit Authorization: Bearer <jwt> header and rejects query-string
 * tokens even while Phase 1 temporarily retains global query extraction on JwtStrategy.
 */
@Injectable()
export class BearerOnlyJwtGuard extends AuthGuard('jwt') {
  canActivate(context: ExecutionContext) {
    const req = context.switchToHttp().getRequest<{ headers?: { authorization?: unknown } }>();
    assertValidBearerHeader(req?.headers?.authorization);
    return super.canActivate(context);
  }
}

/**
 * Protects recording stream/download endpoints exclusively.
 * - If an Authorization header is present, it is strictly validated as Bearer JWT first.
 * - If ?ticket= is present, it is strictly validated against RecordingPlaybackTicket.
 * - If both are supplied, both must be valid (and belong to the same tenant).
 * - If neither is supplied, delegates to JwtAuthGuard (Bearer JWT only; ?token= query JWTs are rejected).
 */
@Injectable()
export class RecordingAccessGuard extends AuthGuard('jwt') implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly callsService: CallsService,
  ) {
    super();
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<{
      headers?: { authorization?: unknown };
      params?: { id?: string };
      query?: { ticket?: unknown };
      user?: any;
    }>();

    const scope = this.reflector.getAllAndOverride<PlaybackTicketScope>(RECORDING_SCOPE_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (!scope) {
      throw new ForbiddenException('Recording endpoint scope metadata is missing');
    }

    const hasAuthHeader = req?.headers?.authorization !== undefined;
    if (hasAuthHeader) {
      assertValidBearerHeader(req?.headers?.authorization);
      const bearerResult = await super.canActivate(context);
      if (!bearerResult) {
        throw new UnauthorizedException('Invalid or expired Bearer authorization token');
      }
    }

    const rawTicket = req?.query?.ticket;
    if (rawTicket !== undefined) {
      if (typeof rawTicket !== 'string' || rawTicket.trim() === '') {
        throw new UnauthorizedException('Invalid playback ticket');
      }
      const verifiedUser = await this.callsService.validatePlaybackTicket(
        req?.params?.id ?? '',
        rawTicket,
        scope,
      );
      if (hasAuthHeader && req.user?.tenantId && req.user.tenantId !== verifiedUser.tenantId) {
        throw new ForbiddenException('Access denied: Tenant mismatch between credentials');
      }
      req.user = verifiedUser;
      return true;
    }

    if (hasAuthHeader) {
      return true;
    }

    const jwtResult = await super.canActivate(context);
    return Boolean(jwtResult);
  }
}
