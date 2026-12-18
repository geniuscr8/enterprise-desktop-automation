// ESLint flat config — enforces the hexagonal architecture invariant:
// src/core/** must stay 100% pure (no electron/playwright/node builtins,
// no process/env access, no imports from outer layers).
import tseslint from 'typescript-eslint';

const CORE_PURITY_MSG =
  'src/core must stay pure: no node builtins, electron or playwright imports. Use driver ports from ./drivers.';
const CORE_LAYER_MSG = 'src/core may not import outer hexagonal layers.';
const RENDERER_MSG = 'Renderer is sandboxed — go through window.automationAPI only.';

// ESLint 9's no-restricted-imports accepts ONE options object with
// `paths` (exact module names) and `patterns` (glob-like groups).
const CORE_RESTRICTED_IMPORTS = {
  paths: [
    { name: 'electron', message: CORE_PURITY_MSG },
    { name: 'playwright', message: CORE_PURITY_MSG },
    { name: 'playwright-core', message: CORE_PURITY_MSG },
  ],
  patterns: [
    {
      group: [
        'electron/**',
        'playwright/**',
        'playwright-core/**',
        'node:*',
        'fs',
        'fs/promises',
        'path',
        'crypto',
        'http',
        'https',
        'url',
        'os',
        'child_process',
      ],
      message: CORE_PURITY_MSG,
    },
    {
      group: ['**/adapters/**', '**/security/**', '**/platform/**', '**/desktop/**', '**/orchestrator/**', '**/ui/**'],
      message: CORE_LAYER_MSG,
    },
  ],
};

const CORE_FORBIDDEN_GLOBALS = [
  { name: 'process', message: 'Inject env/config via RunnerContext — core never reads process.env.' },
  { name: 'Buffer', message: 'Core is environment-agnostic; use Uint8Array.' },
  { name: 'require', message: 'ESM only.' },
  { name: '__dirname', message: 'ESM only.' },
];

export default tseslint.config(
  {
    ignores: ['node_modules/**', 'out/**', 'release/**', 'browsers/**', 'dist/**'],
  },
  ...tseslint.configs.recommended,
  {
    rules: {
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      'no-console': ['warn', { allow: ['warn', 'error'] }],
      eqeqeq: ['error', 'smart'],
      'prefer-const': 'error',
    },
  },
  {
    files: ['src/core/**/*.ts'],
    rules: {
      'no-restricted-imports': ['error', CORE_RESTRICTED_IMPORTS],
      'no-restricted-globals': ['error', ...CORE_FORBIDDEN_GLOBALS],
      'no-console': 'error',
    },
  },
  {
    files: ['src/ui/**/*.ts', 'src/ui/**/*.tsx'],
    rules: {
      // The renderer runs sandboxed: no node/electron entry points.
      'no-restricted-imports': [
        'error',
        {
          paths: [
            { name: 'electron', message: RENDERER_MSG },
            { name: 'playwright', message: RENDERER_MSG },
            { name: 'playwright-core', message: RENDERER_MSG },
          ],
          patterns: [
            {
              group: ['electron/**', 'playwright/**', 'playwright-core/**', 'node:*', 'fs', 'path', 'crypto'],
              message: RENDERER_MSG,
            },
          ],
        },
      ],
    },
  },
  {
    files: ['test/**/*.ts'],
    rules: {
      'no-console': 'off',
    },
  }
);
