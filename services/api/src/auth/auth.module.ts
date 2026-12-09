import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { ConfigModule } from '@nestjs/config';
import { AuthService } from './auth.service.js';
import { AuthController } from './auth.controller.js';
import { JwtStrategy } from './jwt.strategy.js';
import { AuthEmailService } from './auth-email.service.js';
import { PasswordResetEmailService } from './password-reset-email.service.js';
import { IntegrationsModule } from '../integrations/integrations.module.js';

@Module({
  imports: [
    ConfigModule,
    IntegrationsModule,
    PassportModule.register({ defaultStrategy: 'jwt' }),
    JwtModule.register({}), // secrets injected at token-sign time via ConfigService
  ],
  providers: [AuthService, JwtStrategy, AuthEmailService, PasswordResetEmailService],
  controllers: [AuthController],
  exports: [AuthService, JwtStrategy, PassportModule, AuthEmailService, PasswordResetEmailService],
})
export class AuthModule {}
