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
      '**/.svelte-kit/**',
      '**/cdk.out/**',
      '**/coverage/**',
      '**/*.tsbuildinfo',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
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
