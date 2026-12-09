import { IsNotEmpty, IsString } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';

export class VerifyEmailDto {
  @ApiProperty({ description: 'Single-use email verification token received by email' })
  @IsString()
  @IsNotEmpty()
  token!: string;
}
