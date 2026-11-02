import { defineConfig } from '@playwright/test'
import base from '../playwright.config'

/**
 * The e2e suite against a production build, the only place the Content Security Policy exists. The
 * fixture fails a test on any `securitypolicyviolation`. Run `npm run build` first. Tests that
 * import `/orfe/src/...` into the page need the dev server, so they fail here for that reason.
 */
export default defineConfig({
  ...base,
  testDir: '.',
  outputDir: '../test-results',
  use: { ...base.use, baseURL: 'http://localhost:4173/orfe/' },
  webServer: {
    command: 'npx vite preview --port 4173 --strictPort',
    cwd: '..',
    url: 'http://localhost:4173/orfe/',
    reuseExistingServer: false,
    timeout: 60_000,
  },
})
