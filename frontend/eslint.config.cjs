// frontend/eslint.config.cjs
const js = require('@eslint/js');
const globals = require('globals');
const tseslint = require('typescript-eslint');
const react = require('eslint-plugin-react');
const reactHooks = require('eslint-plugin-react-hooks');
const importPlugin = require('eslint-plugin-import');
const unicorn = require('eslint-plugin-unicorn');
const sonarjs = require('eslint-plugin-sonarjs');
const prettier = require('eslint-config-prettier');
const path = require('node:path');

module.exports = tseslint.config(
  // Ignore build artifacts
  {
    ignores: [
      'node_modules/',
      'dist/',
      'build/',
      'coverage/',
      'android/',
      'ios/',
      'babel.config.js',
      'metro.config.js',
    ],
  },

  {
    files: ['**/*.{ts,tsx,js,jsx}'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      parser: tseslint.parser,
      parserOptions: {
        project: path.join(process.cwd(), 'tsconfig.eslint.json'),
        tsconfigRootDir: process.cwd(),
        ecmaFeatures: { jsx: true },
        // Our files import React beside JSX. Newer typescript-eslint parsers
        // read tsconfig's "react-jsx" as "JSX uses no variable" and report
        // each of those imports as unused; naming the pragma counts them.
        jsxPragma: 'React',
      },
      globals: { ...globals.browser, ...globals.node, __DEV__: true },
    },
    plugins: {
      '@typescript-eslint': tseslint.plugin,
      react,
      'react-hooks': reactHooks,
      import: importPlugin,
      unicorn,
      sonarjs,
    },
    settings: {
      react: { version: 'detect' },
      'import/resolver': { typescript: { project: './tsconfig.json' } },
    },
    rules: {
      // Base JS
      ...js.configs.recommended.rules,

      // TS strict + stylistic (type-checked)
      ...tseslint.configs.recommendedTypeChecked[0].rules,
      ...tseslint.configs.stylisticTypeChecked[0].rules,

      // React/Expo friendly
      'react/react-in-jsx-scope': 'off',
      'react/prop-types': 'off',
      'react/jsx-uses-react': 'off',
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'warn',

      // Imports & unicorn
      'import/order': [
        'error',
        {
          alphabetize: { order: 'asc', caseInsensitive: true },
          'newlines-between': 'always',
        },
      ],
      'unicorn/prevent-abbreviations': 'off',
      'unicorn/no-null': 'off',

      // Complexity enforcement
      complexity: ['error', { max: 15 }],
      'max-depth': ['error', { max: 4 }],
      'max-nested-callbacks': ['error', { max: 4 }],
      'sonarjs/cognitive-complexity': ['error', 15],
      'sonarjs/no-collapsible-if': 'error',
      'sonarjs/prefer-single-boolean-return': 'error',
      'sonarjs/no-redundant-jump': 'error',

      // Ban the DOM/web lucide package: its icons return SVG DOM nodes that
      // React Native cannot mount, so they render nothing or crash on device
      // (audit §5.2). `lucide-react-native` exposes the same icon names/props.
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: 'lucide-react',
              message:
                "Import icons from 'lucide-react-native', not 'lucide-react' (DOM-only; crashes on native — audit §5.2).",
            },
          ],
        },
      ],

      // TS hygiene
      '@typescript-eslint/consistent-type-imports': 'error',
      '@typescript-eslint/no-explicit-any': 'warn',
      'no-unused-vars': 'off',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],

      // Complexity limits
      complexity: ['error', { max: 10 }],
      'max-depth': ['error', { max: 3 }],
      'max-nested-callbacks': ['error', { max: 2 }],
      'max-lines-per-function': ['error', { max: 50, skipBlankLines: true, skipComments: true }],

      // SonarJS cognitive complexity and code smells
      'sonarjs/cognitive-complexity': ['error', 10],
      'sonarjs/no-duplicate-string': ['error', { threshold: 3 }],
      'sonarjs/no-identical-functions': 'error',
      'sonarjs/no-collapsible-if': 'error',
      'sonarjs/prefer-single-boolean-return': 'error',
      'sonarjs/no-redundant-jump': 'error',
      'sonarjs/no-small-switch': 'error',
    },
  },

  // Test files: relax rules that conflict with describe/it/expect nesting
  {
    files: ['**/__tests__/**', '**/*.test.{ts,tsx,js,jsx}'],
    rules: {
      'max-nested-callbacks': ['error', { max: 5 }],
      'max-lines-per-function': 'off',
      'sonarjs/no-duplicate-string': 'off',
    },
  },

  // BUG-FRONTEND-INFRA-006 — ban hex color literals in the slice of the
  // codebase that has been migrated to ``design/tokens.ts``. Legacy files
  // (Habits, Map, shared styles with dozens of hex values) are intentionally
  // excluded; they'll be folded in as the design-system migration progresses.
  //
  // BUG-FRONTEND-INFRA-009 — same scope: flag ``TouchableOpacity`` /
  // ``Pressable`` usages that lack an ``accessibilityLabel`` prop.
  {
    files: [
      'src/App.tsx',
      'src/components/**/*.{ts,tsx}',
      'src/context/**/*.{ts,tsx}',
      'src/navigation/**/*.{ts,tsx}',
      'src/features/Auth/**/*.{ts,tsx}',
      'src/features/Settings/**/*.{ts,tsx}',
      'src/features/Feedback/**/*.{ts,tsx}',
      'src/features/Journal/ChatInput.tsx',
      'src/features/Journal/SearchBar.tsx',
      'src/features/Journal/TagFilter.tsx',
      'src/features/Journal/WeeklyPromptBanner.tsx',
      'src/features/Journal/MessageBubble.tsx',
      'src/features/Course/ContentViewer.tsx',
      'src/features/Course/StageSelector.tsx',
      'src/features/Course/ContentCard.tsx',
    ],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: 'Literal[value=/^#[0-9a-fA-F]{3,8}$/]',
          message:
            'Hex color literals are banned in this file. Import from design/tokens.ts instead (BUG-FRONTEND-INFRA-006).',
        },
        {
          selector: 'TemplateLiteral > TemplateElement[value.raw=/^#[0-9a-fA-F]{3,8}$/]',
          message:
            'Hex color literals are banned in this file. Import from design/tokens.ts instead (BUG-FRONTEND-INFRA-006).',
        },
        {
          selector:
            "JSXOpeningElement[name.name=/^(TouchableOpacity|TouchableHighlight|TouchableWithoutFeedback|Pressable)$/]:not(:has(JSXAttribute[name.name='accessibilityLabel'])):not(:has(JSXSpreadAttribute))",
          message:
            'Touchable components must declare accessibilityLabel (BUG-FRONTEND-INFRA-009). Prop-spread components are exempt — use the rule escape hatch only for dynamic wrappers.',
        },
      ],
    },
  },

  // The design-tokens file is the one place hex literals legitimately live.
  // Tests also need to pass hex values into component props to exercise styling.
  {
    files: ['src/design/**/*.{ts,tsx}', '**/__tests__/**', '**/*.test.{ts,tsx,js,jsx}'],
    rules: {
      'no-restricted-syntax': 'off',
    },
  },

  // Prettier last: disables conflicting stylistic rules
  prettier,
);
