import { IsEmail, IsIn, IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { UserRole } from '@prisma/client';

export const ALLOWED_INVITATION_ROLES = [UserRole.AGENT, UserRole.MANAGER] as const;

export class CreateInvitationDto {
  @ApiProperty({ example: 'agent@acme.in' })
  @IsEmail()
  @IsNotEmpty()
  email!: string;

  @ApiPropertyOptional({ example: 'Rahul Verma' })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  name?: string;

  @ApiProperty({ enum: ALLOWED_INVITATION_ROLES, default: UserRole.AGENT })
  @IsIn(ALLOWED_INVITATION_ROLES, {
    message: 'Invitations may only grant AGENT or MANAGER roles',
  })
  role!: 'AGENT' | 'MANAGER';
}
