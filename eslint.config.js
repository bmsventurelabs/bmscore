import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: [
      '**/node_modules/**',
      // Claude Code checks out git worktrees here. They are full copies of the
      // repo, so linting them lints every file a second time under a second
      // tsconfig root — which typescript-eslint refuses to guess between.
      '**/.claude/**',
      '**/dist/**',
      '**/build/**',
      // Next.js build output: generated server bundles, route types and a full
      // copy of the traced node_modules under .next/standalone.
      '**/.next/**',
      '**/next-env.d.ts',
      '**/cdk.out/**',
      '**/coverage/**',
      '**/*.tsbuildinfo',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    // The k6 scenarios run inside k6's own runtime, not Node. `__VU`, `__ITER` and
    // `__ENV` are injected per virtual user, and `open()` reads a file at init time —
    // all real, none of them Node globals. Declared rather than silenced, so a genuine
    // typo in these files is still an error.
    files: ['load-test/k6/**/*.js'],
    languageOptions: {
      globals: {
        __VU: 'readonly',
        __ITER: 'readonly',
        __ENV: 'readonly',
        open: 'readonly',
        console: 'readonly',
      },
    },
  },
  {
    rules: {
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
      '@typescript-eslint/consistent-type-imports': [
        'error',
        { prefer: 'type-imports', fixStyle: 'inline-type-imports' },
      ],
      'no-console': 'off',
    },
  },
);
