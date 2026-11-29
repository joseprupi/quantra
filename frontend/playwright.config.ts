import { defineConfig, devices } from '@playwright/test'

/**
 * End-to-end journeys (e2e/full/**): a real browser driving the portal of a
 * running stack (the root `docker-compose.yml`), with no mocks. Every journey
 * goes through the UI and cross-checks prices against the API directly.
 *
 *   docker compose up -d                      # from the repository root
 *   npx playwright install chromium           # once
 *   npm run test:e2e                          # E2E_PORTAL_URL defaults to http://localhost:5173
 */

const PORTAL_URL = process.env.E2E_PORTAL_URL || 'http://localhost:5173'

export default defineConfig({
  testDir: './e2e',
  testMatch: /full\/.*\.spec\.ts/,
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: 1,
  timeout: 120_000,
  reporter: 'list',
  projects: [
    {
      name: 'full',
      use: {
        ...devices['Desktop Chrome'],
        baseURL: PORTAL_URL,
        trace: 'retain-on-failure',
        screenshot: 'only-on-failure',
      },
    },
  ],
})
