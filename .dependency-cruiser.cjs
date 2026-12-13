// 服务端分层铁律的机器断言——make lint 时执行,规则与代码注释同源。
// 存量豁免(pathNot)须在注释里写明理由,清一批删一批。
const MODULES = [
  'agent',
  'conversation',
  'user',
  'settings',
  'document',
  'email',
  'file',
  'job',
];

// 铁律2/3 的例外:port/token 文件本身
const VIA_PORT_ONLY = {
  path: '^src/server/infrastructure/',
  pathNot: '(port|tokens)\\.ts$',
};

module.exports = {
  forbidden: [
    {
      // 铁律1:domain 不 import 任何上层(含 type)
      name: 'domain-no-upward',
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
      severity: 'error',
      from: {
        path: '^src/server/modules/[^/]+/(application|implementations)/',
      },
      to: VIA_PORT_ONLY,
    },
    {
      // 铁律3:interface 面同上(controllers + 全局 middleware/guards/filters)
      name: 'interface-via-port',
      severity: 'error',
      from: {
        path: '(controller\\.ts$|^src/server/(middleware|filters|guards)/)',
      },
      to: VIA_PORT_ONLY,
    },
    {
      // 铁律4:shared kernels 不反向依赖业务模块
      name: 'shared-kernel-pure',
      severity: 'error',
      from: { path: '^src/(shared|server/(shared|utils))/' },
      to: { path: '^src/(server/)?modules/' },
    },
    // 铁律5:跨 BC 只走 contracts/di-tokens(module 装配文件豁免)
    ...MODULES.map(m => ({
      name: `cross-bc-${m}`,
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
        'tool.service↔registry 动态 import 环为受戒缝(工具登记),不在本规则范围',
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
    // 受戒缝:tool.service→registry 动态 import 的工具登记环不追踪
    doNotFollow: {
      path: 'node_modules|modules/agent/implementations/tools/registry',
    },
    tsConfig: { fileName: 'tsconfig.json' },
    tsPreCompilationDeps: true,
    enhancedResolveOptions: { extensions: ['.ts', '.tsx'] },
  },
};
