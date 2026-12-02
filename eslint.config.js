import tseslint from 'typescript-eslint'

// 决赛前只锁「当前已为 0」或可 warn 引入的坏味道。
// 不要启用 eslint / typescript-eslint recommended：全量规则会在存量代码上爆出大量与本轮无关的违规。
export default tseslint.config(
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      '**/release/**',
      '**/release-verify/**',
      '**/desktop-verify/**',
      '**/artifacts/**',
      '**/coverage/**',
      '**/test-results/**',
      '**/playwright-report/**',
      '**/*.tsbuildinfo',
    ],
  },
  {
    files: [
      'src/**/*.{ts,tsx,js,mjs,cjs}',
      'tests/**/*.{ts,tsx,js,mjs,cjs}',
      'scripts/**/*.{ts,tsx,js,mjs,cjs}',
      'server/**/*.{ts,tsx,js,mjs,cjs}',
      'electron/**/*.{ts,tsx,js,mjs,cjs}',
      '*.config.{ts,tsx,js,mjs,cjs}',
    ],
    languageOptions: {
      parser: tseslint.parser,
      ecmaVersion: 'latest',
      sourceType: 'module',
    },
    plugins: {
      '@typescript-eslint': tseslint.plugin,
    },
    rules: {
      // 为什么：src/tests/scripts/server/electron 里显式 any 目前是 0。any 会把证据链类型抹掉，后续 agent 会照抄。零迁移，直接 error。
      '@typescript-eslint/no-explicit-any': 'error',
      // 为什么：@ts-ignore / @ts-expect-error / @ts-nocheck 目前是 0，用来静默关掉类型检查。三者直接禁止。
      // ts-check 保持允许，避免挡住以后给单个 .mjs 加 // @ts-check（那是类型检查试点，不是逃逸）。
      '@typescript-eslint/ban-ts-comment': ['error', {
        'ts-expect-error': true,
        'ts-ignore': true,
        'ts-nocheck': true,
        'ts-check': false,
      }],
      // 为什么：禁止 test.only / describe.only / it.only 这类聚焦调用被提交，否则全套测试会缩成一条。
      // 选择器必须是「调用」而不是裸的 MemberExpression[property.name='only']：
      // scripts/verify-swarm.mjs 有 CLI 的 args.only，那不是测试聚焦。当前 .only() 调用是 0，直接 error。
      'no-restricted-syntax': ['error', {
        selector: "CallExpression[callee.property.name='only']",
        message: '禁止 test.only / describe.only / it.only 等 .only() 聚焦调用，避免提交只跑单条的测试。',
      }],
      // 为什么：空代码块（含空 catch）会把失败吞掉。覆盖 F2 这类静默 catch。allowEmptyCatch: false 表示空 catch 也算违规。
      // 存量还在（带注释的 catch 按 ESLint 不算空块），先 warn；违规数为 0 连续 2 周再升为 error。
      'no-empty': ['warn', { allowEmptyCatch: false }],
    },
  },
  {
    files: ['tests/**/*.{ts,tsx,js,mjs,cjs}'],
    rules: {
      // 为什么：固定等待会被新测试照抄（e2e 1 处已扩散到 swarm 3 处），也是 M1/M2 各约 90s 的主因。
      // 不把 object 限定为 page：p3 写的是 offline.waitForTimeout，只禁 page. 会漏掉别名，白名单注释也不会命中。
      // 现有 4 处保留并带理由禁用；新增应为 0。先 warn，违规数为 0 连续 2 周再升为 error。
      'no-restricted-properties': ['warn', {
        property: 'waitForTimeout',
        message: '禁止新增 page.waitForTimeout（含 offline 等别名）。改用 expect(...).toBeVisible() 等条件等待；既有调用必须带有理由的行内禁用注释。',
      }],
    },
  },
)
