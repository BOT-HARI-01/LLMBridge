import { defineConfig } from 'vitest/config';

/**
 * Test files that need the `vscode` mock shim install it in beforeAll and
 * remove it in afterAll, so they must not run at the same time as each other
 * (see test/installVscodeMock.js).
 */
export default defineConfig({
  test: {
    fileParallelism: false,
  },
});