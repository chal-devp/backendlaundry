const KNOWN_PLACEHOLDER_PATTERN = /(local-compose|local-development|change-me|replace-with|placeholder|your-secret|not-for-production|example-secret|^dev-only)/i;
const KNOWN_OTP_PLACEHOLDERS = new Set(['local-only-otp-pepper-change-me', 'change-me-otp-pepper']);

export function secretStrengthErrors(secret: string, fieldName: string, production: boolean): string[] {
  const errors: string[] = [];
  if (secret.length < 32) errors.push(`${fieldName} must be at least 32 characters`);
  if (production) {
    if (secret.length < 64) errors.push(`${fieldName} must be at least 64 characters (32 random bytes hex) in production`);
    if (new Set(secret).size < 16) errors.push(`${fieldName} has insufficient character diversity`);
    if (KNOWN_PLACEHOLDER_PATTERN.test(secret)) errors.push(`${fieldName} uses a known placeholder pattern`);
  }
  return errors;
}

export function validateJwtSecrets(input: { accessSecret: string; refreshSecret: string; otpPepper: string; production: boolean }): string[] {
  const errors = [
    ...secretStrengthErrors(input.accessSecret, 'JWT_ACCESS_SECRET', input.production),
    ...secretStrengthErrors(input.refreshSecret, 'JWT_REFRESH_SECRET', input.production),
    ...(input.otpPepper.length < (input.production ? 32 : 16) ? [`OTP_PEPPER is too short for ${input.production ? 'production' : 'development'}`] : [])
  ];
  if (input.accessSecret === input.refreshSecret) errors.push('JWT_ACCESS_SECRET and JWT_REFRESH_SECRET must be different');
  if (input.accessSecret === input.otpPepper || input.refreshSecret === input.otpPepper) errors.push('OTP_PEPPER must differ from JWT secrets');
  if (input.production && (KNOWN_OTP_PLACEHOLDERS.has(input.otpPepper) || KNOWN_PLACEHOLDER_PATTERN.test(input.otpPepper))) errors.push('OTP_PEPPER is a known placeholder');
  return errors;
}

