import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    setupFiles: ['tests/setup.ts'],
    pool: 'forks',
    execArgv: ['--experimental-sqlite', '--no-warnings=ExperimentalWarning'],
    env: { ONCALL_DATA_DIR: '/nonexistent-tests-must-not-touch-data' },
  },
});
