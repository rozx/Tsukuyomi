import js from '@eslint/js';
import globals from 'globals';
import pluginVue from 'eslint-plugin-vue';
import pluginQuasar from '@quasar/app-vite/eslint';
import { defineConfigWithVueTs, vueTsConfigs } from '@vue/eslint-config-typescript';
import prettierSkipFormatting from '@vue/eslint-config-prettier/skip-formatting';

export default defineConfigWithVueTs(
  {
    /**
     * Ignore the following files.
     * Please note that pluginQuasar.configs.recommended() already ignores
     * the "node_modules" folder for you (and all other Quasar project
     * relevant folders and files).
     *
     * ESLint requires "ignores" key to be the only one in this object
     */
    // `.kilo/worktrees/*` 和 `.claude/worktrees/*` 下是被各自代理维护的工作树副本，
    // 各自带独立的 .git。其中的 .ts/.vue 文件未被项目 tsconfig 包含，启用 type-checked
    // lint 会报 "parserOptions.project" 错误——整目录忽略即可。
    // `public/webmcp-relay/*` 是随应用分发的第三方构建产物（@mcp-b/webmcp-local-relay），不参与 lint。
    ignores: ['.kilo/**', '.claude/**', '.orca/**', '.pi/**', 'public/webmcp-relay/**'],
  },

  pluginQuasar.configs.recommended(),
  js.configs.recommended,

  /**
   * https://eslint.vuejs.org
   *
   * pluginVue.configs.base
   *   -> Settings and rules to enable correct ESLint parsing.
   * pluginVue.configs[ 'flat/essential']
   *   -> base, plus rules to prevent errors or unintended behavior.
   * pluginVue.configs["flat/strongly-recommended"]
   *   -> Above, plus rules to considerably improve code readability and/or dev experience.
   * pluginVue.configs["flat/recommended"]
   *   -> Above, plus rules to enforce subjective community defaults to ensure consistency.
   */
  pluginVue.configs['flat/essential'],

  {
    files: ['**/*.ts', '**/*.vue'],
    rules: {
      '@typescript-eslint/consistent-type-imports': ['error', { prefer: 'type-imports' }],
      '@typescript-eslint/no-unused-vars': [
        'warn',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
    },
  },

  // 禁止 services/ai 和 services/scraper 的内部文件从自身 barrel 导入,
  // 以避免 "barrel ↔ 子文件" 形式的循环依赖。外部消费者仍可使用 barrel。
  {
    files: ['src/services/ai/**/*.ts', 'src/services/scraper/**/*.ts'],
    ignores: ['src/services/ai/index.ts', 'src/services/scraper/index.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: 'src/services/ai',
              message:
                '在 services/ai 子目录内请使用具体文件路径（例如 src/services/ai/ai-service-factory），不要从 barrel 导入（防止循环依赖）。',
            },
            {
              name: 'src/services/scraper',
              message:
                '在 services/scraper 子目录内请使用具体文件路径，不要从 barrel 导入（防止循环依赖）。',
            },
          ],
          patterns: [
            {
              group: ['**/index', '../index', '../../index', '../../../index'],
              message: '不要从 "./index" 或 "../index" 等 barrel 导入，请使用具体文件路径。',
            },
            {
              group: ['src/services/agent-mcp', 'src/services/agent-mcp/**', '**/agent-mcp/**'],
              message:
                '站内 Agent 不依赖外部 Agent（MCP）的实现：两边共用的逻辑放进 src/services/agent-base。',
            },
          ],
        },
      ],
    },
  },
  // 站内 Agent 的工具（services/ai）与外部 Agent 的工具（services/agent-mcp）共用的逻辑
  // 放在基底 services/agent-base：两边只依赖基底、互不依赖，基底也不依赖任何一边的实现。
  {
    files: ['src/services/agent-mcp/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['src/services/ai', 'src/services/ai/**', '**/services/ai/**'],
              message:
                '外部 Agent（MCP）的工具不从站内 Agent（services/ai）导入：两边共用的逻辑放进 src/services/agent-base。',
            },
          ],
        },
      ],
    },
  },
  // 服务层不依赖 Pinia：能读写 store 的服务只有基底 services/agent-base（各项操作在这里汇合）。
  // 下面 ignores 里是这条规则加入之前就已存在的例外，不要再往里加；新代码需要 store 时把操作放进基底。
  {
    files: ['src/services/**/*.ts'],
    ignores: [
      'src/services/agent-base/**',
      'src/services/**/*.test.ts',
      'src/services/terminology-service.ts',
      'src/services/character-setting-service.ts',
      'src/services/memory-service.ts',
      'src/services/global-config-cache.ts',
      'src/services/sync-data-service.ts',
      'src/services/proxy-service.ts',
      'src/services/agent-mcp/kernel.ts',
      'src/services/agent-mcp/runtime.ts',
      'src/services/import/import-agent-service.ts',
    ],
    rules: {
      '@typescript-eslint/no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              regex: '^src/stores/',
              allowTypeImports: true,
              message:
                '服务层不直接使用 Pinia store：需要读写 store 的操作放进 src/services/agent-base。',
            },
          ],
        },
      ],
      'no-restricted-syntax': [
        'error',
        {
          selector: 'ImportExpression[source.value=/^src.stores./]',
          message:
            '服务层不直接使用 Pinia store：需要读写 store 的操作放进 src/services/agent-base。',
        },
      ],
    },
  },
  // 工具标准：工具适配层（站内工具、外部 Agent 工具）的读写与业务判断都经由基底 services/agent-base，
  // 不直接使用数据服务与 store。只有类型、各自通道内部的模块、以及按语言取译文这类纯模型读取
  // （services/localization）可以直接导入。
  {
    files: ['src/services/ai/tools/**/*.ts'],
    ignores: ['src/services/ai/tools/**/*.test.ts'],
    rules: {
      '@typescript-eslint/no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              regex: '^src/stores/|^src/services/(?!agent-base/|ai/|localization/)|^\\.\\./\\.\\./',
              allowTypeImports: true,
              message:
                '站内工具不直接使用数据服务与 store：把这段逻辑放进 src/services/agent-base，工具只做参数解析与结果呈现。',
            },
          ],
        },
      ],
      // 动态 import() 同样受限
      'no-restricted-syntax': [
        'error',
        {
          selector:
            'ImportExpression[source.value=/^src.stores.|^src.services.(?!agent-base.|ai.|localization.)/]',
          message:
            '工具适配层不直接使用数据服务与 store（动态 import 也一样）：经由 src/services/agent-base。',
        },
      ],
    },
  },
  // 站内任务管线（翻译 / 润色 / 校对 / 助手等任务的执行）同样经由基底读写数据
  {
    files: ['src/services/ai/tasks/**/*.ts'],
    rules: {
      '@typescript-eslint/no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              regex: '^src/stores/|^src/services/(?!agent-base/|ai/|localization/)',
              allowTypeImports: true,
              message:
                '站内任务管线不直接使用数据服务与 store：把这段逻辑放进 src/services/agent-base。',
            },
          ],
        },
      ],
      'no-restricted-syntax': [
        'error',
        {
          selector:
            'ImportExpression[source.value=/^src.stores.|^src.services.(?!agent-base.|ai.|localization.)/]',
          message:
            '站内任务管线不直接使用数据服务与 store（动态 import 也一样）：经由 src/services/agent-base。',
        },
      ],
    },
  },
  {
    files: ['src/services/agent-mcp/tools/**/*.ts'],
    rules: {
      '@typescript-eslint/no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              regex:
                '^src/stores/|^src/services/(?!agent-base/|agent-mcp/|localization/)|^\\.\\./\\.\\./',
              allowTypeImports: true,
              message:
                '外部 Agent 的工具不直接使用数据服务与 store：把这段逻辑放进 src/services/agent-base，工具只做参数解析与结果呈现。',
            },
          ],
        },
      ],
      // 动态 import() 同样受限
      'no-restricted-syntax': [
        'error',
        {
          selector:
            'ImportExpression[source.value=/^src.stores.|^src.services.(?!agent-base.|agent-mcp.|localization.)/]',
          message:
            '工具适配层不直接使用数据服务与 store（动态 import 也一样）：经由 src/services/agent-base。',
        },
      ],
    },
  },
  {
    files: ['src/services/agent-base/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: [
                'src/services/agent-mcp',
                'src/services/agent-mcp/**',
                'src/services/ai/tools/**',
                'src/services/ai/tasks/**',
              ],
              message:
                '基底不依赖站内 Agent 或外部 Agent 的实现（只可用 services/ai 的 types 与 constants）。',
            },
          ],
        },
      ],
    },
  },
  // https://github.com/vuejs/eslint-config-typescript
  vueTsConfigs.recommendedTypeChecked,

  {
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',

      globals: {
        ...globals.browser,
        ...globals.node, // SSR, Electron, config files
        process: 'readonly', // process.env.*
        ga: 'readonly', // Google Analytics
        cordova: 'readonly',
        Capacitor: 'readonly',
        chrome: 'readonly', // BEX related
        browser: 'readonly', // BEX related
      },
    },

    // add your custom rules here
    rules: {
      'prefer-promise-reject-errors': 'off',
      '@typescript-eslint/no-unused-vars': [
        'warn',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
      '@typescript-eslint/no-misused-promises': 'warn',
      '@typescript-eslint/no-unnecessary-type-assertion': 'warn',
      '@typescript-eslint/no-explicit-any': 'warn',
      '@typescript-eslint/no-floating-promises': 'off',
      // allow debugger during development only
      'no-debugger': process.env.NODE_ENV === 'production' ? 'error' : 'off',
    },
  },

  {
    files: ['src-pwa/custom-service-worker.ts'],
    languageOptions: {
      globals: {
        ...globals.serviceworker,
      },
    },
  },

  prettierSkipFormatting,
);
