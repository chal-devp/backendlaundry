import { defineConfig } from 'vitest/config';
export default defineConfig({
  test: {
    include: ['tests/unit/**/*.test.ts'], environment: 'node',
    env: {
      DATABASE_URL: process.env.DATABASE_URL || 'postgresql://postgres@localhost:55432/test?schema=public',
      JWT_ACCESS_SECRET: 'vitest-only-access-secret-0123456789abcdef0123456789',
      JWT_REFRESH_SECRET: 'vitest-only-refresh-secret-9876543210abcdef98765432'
    }
  }
});
