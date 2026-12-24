import { defineConfig } from '@playwright/test';
import { defineBddConfig } from 'playwright-bdd';

// Only the features that are fully defined are generated and run; the other feature files in this
// folder exist for the editor features (formatting, unmatched steps).
const testDir = defineBddConfig({
  features: 'features/shop.feature',
  steps: 'steps/**/*.ts',
});

export default defineConfig({ testDir });
