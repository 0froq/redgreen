import { defineConfig, globalIgnores, recommended } from 'oxlint-flat-config/vite-plus'

export default defineConfig({
  pack: {
    entry: {
      index: 'src/index.ts',
      cli: 'src/cli.ts',
    },
    dts: true,
  },
  staged: {
    '*': 'vp check --fix',
  },
  fmt: {
    semi: false,
    singleQuote: true,
    arrowParens: 'avoid',
    singleAttributePerLine: true,
  },
  lint: [
    globalIgnores(['dist', 'coverage']),
    recommended,
    {
      name: 'base',
      options: { typeAware: true, typeCheck: true },
      rules: { 'no-console': 'warn' },
    },
    {
      name: 'tests',
      files: ['**/*.test.ts'],
      rules: { 'no-console': 'off' },
    },
  ],
})
