import { Body, Controller, HttpCode, Post } from '@nestjs/common';
import { z } from 'zod';
import { Actor, CurrentActor, Public, parse, phoneSchema } from '../common/http';
import { AuthService } from './auth.service';

const otpRequest = z.strictObject({ phone: phoneSchema });
const otpVerify = z.strictObject({ phone: phoneSchema, code: z.string().regex(/^\d{4,8}$/), whatsappOptIn: z.boolean().optional() });
const staffLogin = z.strictObject({ email: z.string().email().max(200), password: z.string().min(1).max(200), portal: z.enum(['admin', 'packer', 'rider']).optional() });
const refresh = z.strictObject({ refreshToken: z.string().min(20).max(200) });

@Controller('v1/auth')
export class AuthController {
  constructor(private readonly auth: AuthService) {}

  @Public() @Post('otp/request') @HttpCode(200)
  requestOtp(@Body() body: unknown) {
    return this.auth.requestOtp(parse(otpRequest, body).phone);
  }

  @Public() @Post('otp/verify') @HttpCode(200)
  verifyOtp(@Body() body: unknown) {
    const b = parse(otpVerify, body);
    return this.auth.verifyOtp(b.phone, b.code, b.whatsappOptIn);
  }

  /** Mobile-number (Firebase SMS) or Google sign-in done in the app with Firebase Auth. */
  @Public() @Post('firebase') @HttpCode(200)
  firebase(@Body() body: unknown) {
    const b = parse(z.strictObject({ idToken: z.string().min(100).max(5000), whatsappOptIn: z.boolean().optional() }), body);
    return this.auth.firebaseSignIn(b.idToken, b.whatsappOptIn);
  }

  @Public() @Post('staff/login') @HttpCode(200)
  staff(@Body() body: unknown) {
    const b = parse(staffLogin, body);
    return this.auth.staffLogin(b.email, b.password, b.portal);
  }

  @Public() @Post('refresh') @HttpCode(200)
  refresh(@Body() body: unknown) {
    return this.auth.refresh(parse(refresh, body).refreshToken);
  }

  @Post('logout') @HttpCode(204)
  async logout(@CurrentActor() actor: Actor) {
    await this.auth.logout(actor.sessionId);
  }
}
