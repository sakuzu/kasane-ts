// SPDX-FileCopyrightText: 2026 SAKAIDA Atsushi
// SPDX-License-Identifier: Apache-2.0

import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
    // Some tests go through hundreds of seeds, and a slow machine of the CI needs over 5 seconds
    testTimeout: 30_000,
  },
});
