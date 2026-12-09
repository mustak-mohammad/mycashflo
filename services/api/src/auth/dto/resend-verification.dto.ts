import { IsEmail, IsNotEmpty } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';

export class ResendVerificationDto {
  @ApiProperty({ example: 'priya@acme.in' })
  @IsEmail()
  @IsNotEmpty()
  email!: string;
}
