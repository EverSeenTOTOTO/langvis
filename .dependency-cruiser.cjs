// 架构铁律的机器版(人类版见 docs/architecture.md)——make lint 时执行。
// 存量豁免(pathNot)只许对应 architecture.md 的"灰区/受戒缝"清单,清一批删一批。
const MODULES = [
  'agent',
  'conversation',
  'user',
  'settings',
  'document',
  'email',
  'file',
];

// 铁律2/3 的例外:port/token 文件本身 + DatabaseService(事务 manager 面,灰区)
const VIA_PORT_ONLY = {
  path: '^src/server/infrastructure/',
  pathNot: '(port|tokens)\\.ts$|database/database\\.service\\.ts$',
};

module.exports = {
  forbidden: [
    {
      // 铁律1:domain 不 import 任何上层(含 type)
      name: 'domain-no-upward',
      comment: 'docs/architecture.md 铁律 1',
      severity: 'error',
      from: { path: '^src/server/modules/[^/]+/domain/' },
      to: {
        path: [
          '^src/server/modules/[^/]+/(application|infrastructure|implementations)/',
          '^src/server/(infrastructure|middleware|filters|guards|terminal)/',
        ],
      },
    },
    {
      // 铁律2:application/implementations 经 port 消费 infra
      name: 'app-via-port',
      comment: 'docs/architecture.md 铁律 2',
      severity: 'error',
      from: {
        path: '^src/server/modules/[^/]+/(application|implementations)/',
      },
      to: VIA_PORT_ONLY,
    },
    {
      // 铁律3:interface 面同上(controllers + 全局 middleware/guards/filters)
      name: 'interface-via-port',
      comment: 'docs/architecture.md 铁律 3',
      severity: 'error',
      from: {
        path: '(controller\\.ts$|^src/server/(middleware|filters|guards)/)',
      },
      to: VIA_PORT_ONLY,
    },
    {
      // 铁律4:shared kernels 不反向依赖业务模块
      name: 'shared-kernel-pure',
      comment: 'docs/architecture.md 铁律 4',
      severity: 'error',
      from: { path: '^src/(shared|server/(shared|utils))/' },
      to: { path: '^src/(server/)?modules/' },
    },
    // 铁律5:跨 BC 只走 contracts/di-tokens(module 装配文件豁免)
    ...MODULES.map(m => ({
      name: `cross-bc-${m}`,
      comment: 'docs/architecture.md 铁律 5',
      severity: 'error',
      from: {
        path: `^src/server/modules/${m}/`,
        pathNot: '\\.module\\.ts$',
      },
      to: {
        path: `^src/server/modules/(?!${m}(/|$))`,
        pathNot: '(contracts|di-tokens)',
      },
    })),
    {
      // 铁律6:组合根零业务(只许装配:module 文件 + 桥)
      name: 'composition-root-clean',
      comment: 'docs/architecture.md 铁律 6',
      severity: 'error',
      from: { path: '^src/server/(index|app\\.module|load-env|tracing)\\.ts$' },
      to: {
        path: '^src/server/modules/',
        pathNot: '(module|contracts|di-tokens)',
      },
    },
    {
      // 铁律7:domain+application 无环(implementations 的受戒缝不在范围)
      name: 'no-cycles-core',
      comment:
        'tool.service↔registry 动态 import 环为受戒缝(architecture.md),不在本规则范围',
      severity: 'error',
      from: {
        path: '^src/server/modules/[^/]+/(domain|application)/',
        pathNot: 'tool\\.service\\.ts$',
      },
      to: {
        path: '^src/server/modules/[^/]+/(domain|application)/',
        circular: true,
      },
    },
  ],
  options: {
    // 受戒缝:tool.service→registry 动态 import 的工具登记环不追踪(architecture.md)
    doNotFollow: {
      path: 'node_modules|modules/agent/implementations/tools/registry',
    },
    tsConfig: { fileName: 'tsconfig.json' },
    tsPreCompilationDeps: true,
    enhancedResolveOptions: { extensions: ['.ts', '.tsx'] },
  },
};
