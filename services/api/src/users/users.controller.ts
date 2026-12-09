import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Param,
  Body,
  UseGuards,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/jwt-auth.guard.js';
import { RolesGuard } from '../auth/roles.guard.js';
import { Roles } from '../auth/roles.decorator.js';
import { CurrentUser } from '../auth/current-user.decorator.js';
import type { AuthUser } from '../auth/current-user.decorator.js';
import { UsersService } from './users.service.js';
import { UpdateUserDto } from './dto/update-user.dto.js';
import { CreateInvitationDto } from './dto/create-invitation.dto.js';
import { UserRole } from '@prisma/client';

@ApiTags('users')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Controller('users')
export class UsersController {
  constructor(private readonly usersService: UsersService) {}

  @Get()
  @Roles(UserRole.ADMIN)
  @ApiOperation({ summary: 'List all users in the current tenant (Admin only)' })
  findAll(@CurrentUser() user: AuthUser) {
    return this.usersService.findAll(user);
  }

  @Get('invitations')
  @Roles(UserRole.ADMIN)
  @ApiOperation({ summary: 'List workspace invitations in current tenant (Admin only)' })
  listInvitations(@CurrentUser() user: AuthUser) {
    return this.usersService.listInvitations(user);
  }

  @Post('invitations')
  @Roles(UserRole.ADMIN)
  @ApiOperation({ summary: 'Create and dispatch a workspace invitation (Admin only, AGENT/MANAGER only)' })
  createInvitation(@CurrentUser() user: AuthUser, @Body() dto: CreateInvitationDto) {
    return this.usersService.createInvitation(user, dto);
  }

  @Delete('invitations/:id')
  @Roles(UserRole.ADMIN)
  @ApiOperation({ summary: 'Revoke a pending workspace invitation (Admin only)' })
  revokeInvitation(@Param('id') id: string, @CurrentUser() user: AuthUser) {
    return this.usersService.revokeInvitation(id, user);
  }

  @Get(':id')
  @Roles(UserRole.ADMIN)
  @ApiOperation({ summary: 'Get a user by ID in the current tenant (Admin only)' })
  findOne(@Param('id') id: string, @CurrentUser() user: AuthUser) {
    return this.usersService.findOne(id, user);
  }

  @Patch(':id')
  @Roles(UserRole.ADMIN)
  @ApiOperation({ summary: 'Update a user role, name, or status (Admin only)' })
  update(
    @Param('id') id: string,
    @CurrentUser() user: AuthUser,
    @Body() dto: UpdateUserDto,
  ) {
    return this.usersService.update(id, user, dto);
  }
}
