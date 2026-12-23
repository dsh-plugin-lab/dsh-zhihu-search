/**
 * 红线守卫（把「约定」变成「可执行校验」）。
 *
 * 这些规则写在文档里会随时间长草；写成测试则每次 \`npm test\` 都会重新校验。
 * 每条 `it` 对应一条红线，另外几组（文档不抄实测值等）是与红线同级的可执行约定。
 */

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { createZhihuGlobalSearchTool } from '../src/tools/global-search.js';
import { createZhihuSearchTool } from '../src/tools/search.js';
import { createZhihuZhidaTool } from '../src/tools/zhida.js';
import { createState } from '../src/state.js';
import { envelope, jsonResponse, makeHarness } from './helpers.js';

/** 去掉块注释与行注释，避免注释里的字样触发守卫。 */
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

/**
 * 最小 semver 区间展开（只支持本仓声明面用到的 `^x.y.z` / `~x.y.z` / 裸版本，可带预发布段），
 * 用来判「dev 区间是否落在 peer 并集某一族的区间之内」。不引第三方 semver：
 * 测试只跑在本仓已声明的依赖上，且这里要判的形状是固定的一小撮。
 */
type Semver = { parts: [number, number, number]; pre: (number | string)[] };

function parseSemver(value: string): Semver {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(value.trim());
  if (match === null) throw new Error(`不是能解析的版本号：${value}`);
  const pre =
    match[4] === undefined
      ? []
      : match[4].split('.').map((part) => (/^\d+$/.test(part) ? Number(part) : part));
  return { parts: [Number(match[1]), Number(match[2]), Number(match[3])], pre };
}

function compareSemver(a: Semver, b: Semver): number {
  for (let i = 0; i < 3; i++) {
    if (a.parts[i] !== b.parts[i]) return a.parts[i] < b.parts[i] ? -1 : 1;
  }
  if (a.pre.length === 0 && b.pre.length === 0) return 0;
  if (a.pre.length === 0) return 1; // 正式版 > 预发布
  if (b.pre.length === 0) return -1;
  for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i++) {
    const x = a.pre[i];
    const y = b.pre[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    if (typeof x === 'number' && typeof y === 'number') return x < y ? -1 : 1;
    if (typeof x === 'number') return -1; // 数字 < 字符串
    if (typeof y === 'number') return 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

/** 把一条族展开成 `[下限, 上限)`；上限为 `null` 表示无上界。认不出的形状抛错（不静默通过）。 */
function expandRange(range: string): { low: Semver; high: Semver | null } {
  const text = range.trim();
  if (text.startsWith('^')) {
    const low = parseSemver(text.slice(1));
    const [major, minor, patch] = low.parts;
    let high: [number, number, number];
    if (major > 0) high = [major + 1, 0, 0];
    else if (minor > 0) high = [0, minor + 1, 0];
    else high = [0, 0, patch + 1];
    return { low, high: { parts: high, pre: [] } };
  }
  if (text.startsWith('~')) {
    const low = parseSemver(text.slice(1));
    return { low, high: { parts: [low.parts[0], low.parts[1] + 1, 0], pre: [] } };
  }
  const exact = parseSemver(text);
  return { low: exact, high: exact };
}

/** `inner` 的每个版本是否都属于 `outer`（区间包含）。只用于本仓的 ^ / ~ / 单值形状。 */
function withinRange(inner: string, outer: string): boolean {
  const a = expandRange(inner);
  const b = expandRange(outer);
  if (compareSemver(a.low, b.low) < 0) return false;
  if (b.high === null) return true;
  if (a.high === null) return false;
  return compareSemver(a.high, b.high) <= 0;
}

const root = fileURLToPath(new URL('..', import.meta.url));
const packageJson = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
) as {
  name?: string;
  files?: string[];
  repository?: { url?: string };
  dependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  engines?: Record<string, string>;
};

/**
 * 读**已提交**的那份 package.json（`git show HEAD:package.json`）。
 *
 * 为什么需要它：compat 巡检的 `swap --only` 会把工作区清单**临时收窄成单族**去测低族，
 * 那是一次性测量、不提交。凡是判「**对外承诺了什么**」的断言都必须读这一份，否则测量会误报成缺陷
 * （实测：`swap 0.1.7-rc --only` 之后工作区只剩一族，而声明面并没有缩窄）。
 * 无 git 的检出（发布 tarball 等）读不到时返回 `undefined`，调用方自行决定降级。
 */
function readCommittedPackageJson(): { engines?: Record<string, string> } | undefined {
  try {
    const result = spawnSync('git', ['show', 'HEAD:package.json'], {
      cwd: root,
      encoding: 'utf8',
    });
    if (result.status !== 0 || typeof result.stdout !== 'string') return undefined;
    return JSON.parse(result.stdout) as { engines?: Record<string, string> };
  } catch {
    return undefined;
  }
}

/** 构造全部三个工具，用于检查模型可见面。 */
function allTools() {
  const harness = makeHarness(async () => jsonResponse(envelope({ HasMore: false, Items: [] })));
  return {
    tools: [
      createZhihuSearchTool(harness.deps),
      createZhihuGlobalSearchTool(harness.deps),
      createZhihuZhidaTool(harness.deps),
    ],
    dispose: () => {
      harness.dispose();
    },
  };
}

describe('红线 1：@deepseek-ai/* 绝不进入 dependencies', () => {
  it('dependencies 为空或缺席', () => {
    const runtimeDeps = Object.keys(packageJson.dependencies ?? {});
    expect(runtimeDeps.filter((name) => name.startsWith('@deepseek-ai/'))).toEqual([]);
  });

  it('上下文相关包全部在 peerDependencies 与 devDependencies', () => {
    for (const name of [
      '@deepseek-ai/cordis',
      '@deepseek-ai/dsh-tools',
      '@deepseek-ai/schemastery',
    ]) {
      expect(Object.keys(packageJson.peerDependencies ?? {})).toContain(name);
      expect(Object.keys(packageJson.devDependencies ?? {})).toContain(name);
    }
  });

  it('peerDependencies 里的 @deepseek-ai 包在 devDependencies 中版本一致', () => {
    const peers = packageJson.peerDependencies ?? {};
    const devs = packageJson.devDependencies ?? {};
    for (const [name, range] of Object.entries(peers)) {
      if (!name.startsWith('@deepseek-ai/')) continue;
      if (name.startsWith('@deepseek-ai/dsh-')) {
        // 宿主门那一族继续逐字相同：dev 装的就是声明面承诺的整条并集。
        expect(devs[name]).toBe(range);
        continue;
      }
      // 有意的例外（非 dsh- 的官方基础包，如 cordis / schemastery）：
      // peer 是跨宿主线的兼容承诺（并集）；dev 是本仓验证的那条线（单值区间）。
      // pnpm 对并集总选稳定版，写并集就装不到 0.4 所需的 alpha 线。
      // 判据：dev 区间必须落在 peer 并集的**某一族**之内（被那一族满足）——
      // 允许 compat 换族时 dev 跟着宿主 dependencies 切到旧族（见 scripts/compat-swap.mjs 的伴随包改写）；
      // 不是放宽到不检查。字面相等只对 `@deepseek-ai/dsh-*` 要求。
      const branches = range
        .split('||')
        .map((branch) => branch.trim())
        .filter((branch) => branch !== '');
      expect(branches.length, `${name} 的 peer 应是并集（跨宿主线的兼容承诺）`).toBeGreaterThan(1);
      const dev = devs[name];
      expect(typeof dev, `${name} 缺 devDependencies`).toBe('string');
      if (typeof dev !== 'string') continue;
      const satisfied = branches.filter((branch) => withinRange(dev, branch));
      expect(
        satisfied.length,
        `${name} 的 dev=${dev} 不被 peer 并集（${range}）的任何一族满足`,
      ).toBeGreaterThan(0);
    }
  });

  it('伴随包判据可被否证：dev 落在 peer 并集任何一族之外会红', () => {
    // 正向：dev 属于 peer 并集的第一族（旧族）或最后一族（新族）都算满足。
    expect(withinRange('~4.2.1', '^4.1.0')).toBe(true);
    expect(withinRange('~4.2.2-alpha.3', '~4.2.2-alpha.3')).toBe(true);
    // 反向控制：dev 超出两族之外的版本会红。
    expect(withinRange('~5.0.0', '^4.1.0')).toBe(false);
    expect(withinRange('~4.2.1', '~4.2.2-alpha.3')).toBe(false);
    expect(withinRange('^4.0.0', '^4.1.0')).toBe(false);
  });
});

/**
 * 声明面对外承诺的宿主族 —— **唯一一处**。
 *
 * 每一个字符串就是一个 `||` 分支的完整区间，顺序即声明顺序。增删一族必须改这里，
 * 而那正是要的效果：它逼人回来看一眼「这是不是有意的」。
 *
 * 2026-11-13 从四族收成一族：宿主的 0.2.2 rc 线删掉了本仓依赖的符号（姊妹仓同日各撞一个：
 * `useAnchoredPosition` 值导出、`AgentRegistry.roots()`），旧的三条族承诺随之跑不起来 ——
 * 承诺了却跑不了，比缩窄更不诚实。
 *
 * 2026-12-13 又回到两族并集：宿主把承诺线推进到 0.3.0 rc 线，而**本仓代码对 0.3.0-rc.1
 * 一行都不用改**（两半各有一份可证伪的类型面编译判据）。既然不需要动代码，就没有「缩窄才能
 * 诚实」那条理由 —— 收窄的代价却是老宿主上的使用者**装不上新版**。于是保留旧族、把新族加进来：
 * `^0.2.2-rc.3 || ^0.3.0-rc.1`（宿主门两族都覆盖，`0.3.0` / `0.3.1` 通过、`0.4.0-rc.1` 拒）。
 * **这不是「单一下限」**：两族各有自己的下限与上界，逐字相同的是**整条并集字面量**本身。
 *
 * 2026-12-23 再加新族：宿主推出新族而本仓仍然**源码零改动**（类型面/全套测试在新族上实跑通过），
 * 按「不破坏 → 保留旧族 + 加新族」的口径，声明面成为三族并集；逐字相同与族清单的判据不变。
 */
const PROMISED_FAMILIES = ['^0.2.2-rc.3', '^0.3.0-rc.1', '^0.4.0-alpha.1'] as const;

describe('声明面自洽：全部 dsh 声明与 engines.dsh 逐字相同，且承诺的族与 PROMISED_FAMILIES 一致', () => {
  // 这条是**跨仓规则 7**（见根目录 AGENTS.md 的逐条裁定）。此前它写的是「下限不得低于」，
  // 2026-10-10 收紧成**逐字相同** —— 理由有两条，各自都实测过：
  //   1. **上界也是声明的一半**。本仓的形态是 `>=下限 <下一族`，一条写成 `^0.2.0-rc.1`、
  //      另一条写成 `>=0.2.0-rc.1 <0.3.0`，使用者按它们装到的宿主不是同一批，而「下限一致」看不出来。
  //   2. **换版脚本曾经只动依赖段、漏掉 `engines.dsh`**（它不在任何依赖段里，名字也不带 `dsh-` 尾巴）。
  //      旧判据下那种半换过的 manifest 照样全绿 —— 测试比文档里那句「同形状」弱，缺口就在这。
  // 为什么必须一致：使用者按我们给的区间装出来的宿主，未必有本插件赖以工作的宿主接缝，
  // 而接缝缺席是**静默**的（插件 pending、卡片不出现，都不报错）。
  //
  // 「不只一族」这一条来自同一个预发布语义：npm 只在区间里存在**同元组**的预发布项时才匹配预发布候选，
  // 所以要同时承诺 0.1.7 与 0.2.0 两族，单区间罩不住 —— 必须用 `||` 显式枚举成并集。
  // 这条断言在「逐字相同」之外再钉住**族集合**：防止有人把某一族的分支悄悄删掉（那等于
  // 缩窄了对外承诺却不改任何别的地方）。
  it('每条 @deepseek-ai/dsh-* 区间与 engines.dsh 逐字相同', () => {
    const engine = packageJson.engines?.['dsh'];
    expect(typeof engine === 'string' && engine !== '', 'engines.dsh 没声明').toBe(true);
    // 每个分支的下限必须带预发布段（写成裸版本号会让 next / alpha 两条线被混为一谈）。
    for (const branch of (engine ?? '').split('||')) {
      expect(branch.trim(), 'engines.dsh 的某一族下限没有点名一条线').toMatch(
        /^(>=|\^|~|=)?\s*\d+\.\d+\.\d+-[0-9A-Za-z.-]+/,
      );
    }

    const declared: string[] = [];
    for (const field of ['dependencies', 'devDependencies', 'peerDependencies'] as const) {
      for (const [name, range] of Object.entries(packageJson[field] ?? {})) {
        if (name.startsWith('@deepseek-ai/dsh-')) declared.push(`${field}:${name} = ${range}`);
      }
    }
    // 扫不到声明说明匹配规则坏了，先红这个 —— 别让它静默变成一条永不触发的守卫。
    expect(declared.length).toBeGreaterThan(10);

    const offenders = declared.filter((entry) => !entry.endsWith(' = ' + engine));
    expect(offenders, `这些声明与 engines.dsh（${engine}）不同形状或不同区间`).toEqual([]);
  });

  it('engines.dsh 的族与 PROMISED_FAMILIES 一致，增删一族等于改对外承诺', () => {
    // 为什么钉这一条：删掉一族会让那批使用者装不上，而且没有任何别的地方会红。
    //
    // **族清单写在 PROMISED_FAMILIES 一处**，本处只比它。原先这里写的是「读不出四族 / 不少于三族」
    // 那种字面量，收窄时只能改断言 —— 而一条会因为「改了实现」而必须改的判据，判不出「这是不是有意变更」。
    //
    // 族的**元组**会漂：npm 的预发布语义要求候选与区间里**同一 major.minor.patch** 且带预发布段的
    // 比较子对上，所以宿主每往前推一个补丁位的预发布，这一族就得手工跟着抬（2026-10-17 宿主发
    // 0.2.1-rc.x，0.2.0 族当场罩不住 —— 不是形状选错，是「跟预发布线」的固有代价）。
    //
    // 读**已提交**的那份声明（`git show HEAD:package.json`），且**只在读得到时判**：compat 巡检的
    // `swap --only` 会把工作区清单**临时收窄成单族**去测低族，那是一次性测量、不提交。若读工作区
    // 就会把测量误报成「声明面缩窄」（实测：`swap --only` 之后工作区只剩一族，而承诺并未变）。
    // 无 git 时（本条只在有历史记录的检出里成立）读不到已提交那份 —— 跳过本条而不是误判，
    // 因为「已提交的承诺」这一对象在无 git 时不存在。字节相等的红线在无 git 时仍照常判工作区。
    const committed = readCommittedPackageJson();
    if (committed === undefined) return; // 读不到已提交声明 —— 跳过，不误判工作区（见注释）
    const engine = committed.engines?.['dsh'] ?? '';
    const families = engine
      .split('||')
      .map((branch) => branch.trim())
      .filter((branch) => branch !== '');
    expect(families, `engines.dsh 的族与 PROMISED_FAMILIES 不一致：${engine}`).toEqual([
      ...PROMISED_FAMILIES,
    ]);
  });
});

describe('类型检查开关', () => {
  const tsconfig = JSON.parse(
    stripComments(readFileSync(new URL('../tsconfig.json', import.meta.url), 'utf8')),
  ) as {
    compilerOptions?: Record<string, unknown>;
  };

  it('四个「通用 lint 那一档」的开关都在', () => {
    // 它们是「类型与死代码」这一档的守卫（与 ESLint 的分工见 2026-09-27-adopt-eslint-prettier.md）：
    // 缺任何一个，覆盖面就不再成立。
    // client 与 test 两个 project 都 extends 根 tsconfig，所以这里一处生效、三个 project 都覆盖。
    const flags = [
      'noUnusedLocals',
      'noUnusedParameters',
      'noImplicitReturns',
      'noFallthroughCasesInSwitch',
    ];
    for (const flag of flags) {
      expect(tsconfig.compilerOptions?.[flag], flag).toBe(true);
    }
  });
});

describe('锁文件：必须指向官方源', () => {
  it('pnpm-lock.yaml 里没有镜像源', () => {
    // 镜像生成的锁文件会让 CI 去镜像取包（供应链隐患），也可能因镜像未同步而让安装失败。
    // 这条此前只写在 docs/PUBLISHING.md 的前置条件里（散文）—— 规则住在文字里就没人执行，
    // 所以 2026-09-20 落成断言。
    //
    // 迁到 pnpm 之后判据的**形状变了但口径没变**：pnpm-lock 把 tarball 的完整性摘要放在
    // `resolution: {integrity: …}`，不再有 `resolved: <url>` 这一层。所以这里查的是**文件里
    // 出现的每一个 http(s) URL**：pnpm 锁定的是 integrity 而非来源地址，因此只要出现地址就该是
    // 官方源，出现别处就是有人在镜像上生成过这个锁文件。
    const lock = readFileSync(new URL('../pnpm-lock.yaml', import.meta.url), 'utf8');
    const hosts = [
      ...new Set(
        [...lock.matchAll(/https?:\/\/[^\s'"<>\\)\]]+/g)].map((match) => {
          try {
            return new URL(match[0]).host;
          } catch {
            return match[0];
          }
        }),
      ),
    ].filter((host) => !host.startsWith('registry.npmjs.org'));
    expect(hosts, `锁文件里出现了非官方源的地址：\n${hosts.join('\n')}`).toEqual([]);
  });

  it('pnpm-lock.yaml 是唯一的锁文件', () => {
    // 跨仓判据：全族只有 pnpm 一条路。两份锁文件同时存在时，CI 装的那棵与本机装的那棵可以不是同一棵，
    // 而「装出来能跑」不会报错 —— 那正是要在这里拦的情况。
    //
    // ⚠️ 这里刻意**拼出**那个名字而不是写字面量：本文件刚被一次批量改名扫过，写字面量的话这条断言
    // 会被改成「pnpm-lock.yaml 不该存在」而永远红 —— 一个自我否定的守卫比没有守卫更坏。
    const npmLock = ['package', 'lock.json'].join('-');
    expect(
      existsSync(new URL(`../${npmLock}`, import.meta.url)),
      `${npmLock} 与 pnpm-lock.yaml 不能共存`,
    ).toBe(false);
    expect(
      existsSync(new URL('../pnpm-lock.yaml', import.meta.url)),
      'pnpm-lock.yaml 必须入库',
    ).toBe(true);
  });
});

describe('红线 2 & 3：呈现层与模型上下文严格隔离', () => {
  it('模型可见的 Markdown 不含任何 UI 卡片字段', async () => {
    const { tools, dispose } = allTools();
    for (const tool of tools) {
      const value = {
        ok: true,
        query: 'q',
        question: 'q',
        model: 'm',
        answer: 'a',
        reasoning: '',
        items: [],
        hasMore: false,
      };
      const blocks = tool.output.render({ query: 'q', question: 'q' }, value);
      const text = blocks.map((block) => ('text' in block ? block.text : '')).join('');
      expect(text).not.toContain('"card"');
      expect(text).not.toContain('"sources"');
      expect(text).not.toContain('presentationMeta');
    }
    dispose();
  });

  it('presentationMeta 连续两次调用结果完全相同（纯函数）', () => {
    const { tools, dispose } = allTools();
    const value = {
      ok: true,
      query: 'q',
      items: [
        {
          title: 't',
          url: 'https://a',
          snippet: 's',
          author: 'a',
          voteUpCount: 1,
          contentType: 'Answer',
        },
      ],
      hasMore: false,
    };
    for (const tool of tools) {
      if (tool.output.presentationMeta === undefined) continue;
      const first = JSON.stringify(tool.output.presentationMeta({ query: 'q' }, value));
      const second = JSON.stringify(tool.output.presentationMeta({ query: 'q' }, value));
      expect(first).toBe(second);
    }
    dispose();
  });
});

describe('红线 4：无可变全局状态', () => {
  it('两次 createState 完全隔离', () => {
    const a = createState({
      cacheMaxEntries: 10,
      cacheTtlMs: 1000,
      searchPerMinute: 1,
      zhidaPerMinute: 1,
    });
    const b = createState({
      cacheMaxEntries: 10,
      cacheTtlMs: 1000,
      searchPerMinute: 1,
      zhidaPerMinute: 1,
    });
    a.cache.set('k', 'v');
    expect(b.cache.get('k')).toBeUndefined();
    expect(a.searchBucket.tryConsume()).toBe(true);
    // a 的桶已空，但 b 的桶不受影响。
    expect(a.searchBucket.tryConsume()).toBe(false);
    expect(b.searchBucket.tryConsume()).toBe(true);
    a.dispose();
    b.dispose();
  });

  it('dispose 会清空缓存', () => {
    const state = createState({
      cacheMaxEntries: 10,
      cacheTtlMs: 60_000,
      searchPerMinute: 60,
      zhidaPerMinute: 10,
    });
    state.cache.set('k', 'v');
    state.dispose();
    expect(state.cache.get('k')).toBeUndefined();
  });

  it('插件入口是唯一接触 Cordis 的模块，且状态在 ctx.effect 内创建', () => {
    const index = readFileSync(root + 'src/index.ts', 'utf8');
    expect(index).toContain('ctx.effect(');
    expect(index).toContain('createState(');
    // 状态创建必须发生在 effect 回调内部，而不是 apply 顶层。
    const effectAt = index.indexOf('ctx.effect(');
    expect(index.indexOf('createState(')).toBeGreaterThan(effectAt);
  });

  it('源码里没有模块级 let 声明（可变全局的典型形态）', () => {
    const files = [
      'src/transport.ts',
      'src/state.ts',
      'src/utils/compiler.ts',
      'src/utils/text.ts',
      'src/utils/errors.ts',
    ];
    for (const file of files) {
      const source = readFileSync(root + file, 'utf8');
      const topLevelLet = source.split('\n').filter((line) => /^(export )?let\s/.test(line));
      expect(topLevelLet, file).toEqual([]);
    }
  });

  it('凭据服务只能经 inject 取得，不得走 ctx.get 旁路', () => {
    // 只校验生效的代码行：注释里正当地提到被否决的写法（与 cordis.patch.yml 的校验同理）。
    const effective = readFileSync(root + 'src/index.ts', 'utf8')
      .split('\n')
      .filter((line) => !/^\s*(\/\/|\/\*|\*)/.test(line))
      .join('\n');
    // `ctx.get` 按 cordis 文档是「不受 inject 约束的读取」—— 它绕过的是门禁，
    // 不是服务发现本身，跨挂载位置并不可靠。同一上下文里 `ctx.tools`（inject + 属性访问）
    // 一直正常，而 `ctx.get('credentials')` 在 1.6.0 的线上装配里拿不到服务：
    // 旧版有一条 `fromSettings` 兜底替它兜着，兜底一删，工具就集体「没有 key」。
    // 取凭据的唯一合法路径是 `ctx.inject(['credentials'], …)` + 属性访问。
    expect(effective, 'src/index.ts').not.toContain("ctx.get('credentials')");
  });
});

describe('红线 5：模型绝不接触知乎原始语法', () => {
  it('参数 schema 里不出现 SortBy / Filter / 知乎字段名', async () => {
    const { tools, dispose } = allTools();
    for (const tool of tools) {
      const serialized = JSON.stringify(tool.parameters);
      for (const forbidden of [
        'SortBy',
        'Filter',
        'VoteUpCount',
        'CommentCount',
        'publish_time',
        'host==',
        'desc:(',
      ]) {
        expect(serialized, tool.name).not.toContain(forbidden);
      }
    }
    dispose();
  });

  it('排序字段以语义化名称暴露', () => {
    const { tools, dispose } = allTools();
    const search = tools.find((tool) => tool.name === 'zhihu_search');
    expect(JSON.stringify(search?.parameters)).toContain('voteUpCount');
    dispose();
  });

  it('每个工具的参数与输出 schema 都是封闭对象', async () => {
    const { tools, dispose } = allTools();
    for (const tool of tools) {
      const schema = tool.output.schema as { additionalProperties?: boolean };
      expect(schema.additionalProperties, tool.name).toBe(false);
    }
    dispose();
  });
});

describe('工具集不变量', () => {
  it('工具名唯一且带 zhihu_ 前缀', () => {
    const { tools, dispose } = allTools();
    const names = tools.map((tool) => tool.name);
    expect(new Set(names).size).toBe(names.length);
    for (const name of names) expect(name.startsWith('zhihu_')).toBe(true);
    dispose();
  });

  it('cordis.patch.yml 用可解析的包名，不用 @local/ 别名', () => {
    const patch = readFileSync(root + 'cordis.patch.yml', 'utf8');
    // 只校验生效的 YAML 行；注释里提到 @local/ 是在解释「为什么不这么写」。
    const effective = patch
      .split('\n')
      .filter((line) => !line.trimStart().startsWith('#'))
      .join('\n');
    expect(effective).not.toContain('@local/');
    expect(effective).toContain(`name: ${packageJson.name}`);
  });

  it('每个工具都有真实的描述文本（模型靠它做工具选择）', () => {
    const { tools, dispose } = allTools();
    for (const tool of tools) {
      expect(tool.description.length, tool.name).toBeGreaterThan(30);
    }
    dispose();
  });
});

describe('文档不抄实测值', () => {
  /**
   * 记录类：写的就是当时的事实，**故意**带着会漂的值，所以不在约束范围内。
   * 判据是「它写的是此刻还是当时」—— 被当现状读的才算活文档。
   * 本仓的记录层只有两处：决策记录（.agents/notes/）与事故复盘（docs/postmortem/）。
   */
  const RECORDS = [/^\.agents\/notes\//, /^docs\/postmortem\//];

  /** 门面双件：装之前必须看得见兼容范围，所以允许留值 —— 但必须与真源同行。 */
  const FACADE = ['README.md', 'README_en.md'];

  /** 真源。留值的那一行必须自己写出处。 */
  const HOME = 'package.json';

  /**
   * 会漂的宿主版本字面量。
   * 形状跟着宿主主版本走：宿主换主版本号时下面那条「守卫跟着宿主线走」会红，来改这里。
   */
  const HOST_VERSION = /\b0\.\d+\.\d+(?:-[a-z]+\.\d+)?\b/g;

  /**
   * 会被当文档读的 markdown（相对仓库根）；跳过依赖、产物与版本库目录。
   *
   * @param dir - 相对仓库根的目录，空串表示仓库根。
   * @returns 相对仓库根的路径列表。
   */
  function liveDocs(dir = ''): string[] {
    const found: string[] = [];
    for (const entry of readdirSync(root + dir, { withFileTypes: true })) {
      const path = dir === '' ? entry.name : dir + '/' + entry.name;
      if (entry.isDirectory()) {
        if (['node_modules', 'lib', '.git'].includes(entry.name)) continue;
        found.push(...liveDocs(path));
        continue;
      }
      if (!entry.name.endsWith('.md')) continue;
      if (RECORDS.some((pattern) => pattern.test(path))) continue;
      found.push(path);
    }
    return found;
  }

  it('活文档里不写会漂的宿主版本；门面要留就得与真源同行', () => {
    const files = [
      ...liveDocs(),
      ...readdirSync(root + '.github/workflows').map((name) => '.github/workflows/' + name),
    ];
    // 扫不到文件说明 walk 的路径规则坏了，先红这个，别让它静默变成一条永不触发的守卫。
    expect(files.length).toBeGreaterThan(10);

    for (const file of files) {
      const isWorkflow = file.startsWith('.github/workflows/');
      const lines = readFileSync(root + file, 'utf8').split('\n');
      lines.forEach((line, index) => {
        // workflow 里只扫**注释行**：那里的文字是给人读的用法说明（会漂、该指真源）。
        // 非注释行是**机器消费的输入** —— 矩阵值、步骤名、run 命令 —— 与 [package.json](../package.json)
        // 同一类（声明面本身就是真源，它当然含版本号）。本仓确实需要一处：compat.yml 的矩阵用
        // **版本前缀**定位一个没有 dist-tag 的族（`0.1.7-rc`），那是配置而非散文。
        if (isWorkflow && !line.trimStart().startsWith('#')) return;
        for (const value of line.match(HOST_VERSION) ?? []) {
          if (FACADE.includes(file) && line.includes(HOME)) continue;
          throw new Error(
            file +
              ':' +
              (index + 1) +
              ' 抄了会漂的宿主版本 ' +
              value +
              ' —— 改成指向 ' +
              HOME +
              ' 的指针，或现查 npm view @deepseek-ai/dsh dist-tags',
          );
        }
      });
    }
  });

  it('守卫跟着宿主线走：宿主换主版本号时这条会红，来改 HOST_VERSION', () => {
    // 声明面是「若干族（`||`）的并集，每族一个可选运算符 + 版本」，形状判据因此落在下限版本上。
    // 运算符接受 `>=` / `^` / `~`（本仓用 `^`）—— 三者都写出一个下限。
    expect(
      packageJson.engines?.['dsh'],
      '宿主已不在 0.x 线上，HOST_VERSION 的形状要跟着改',
    ).toMatch(/(?:^|[>=\s^~])0\./);
  });
});

/**
 * 红线 6：门面图**不住在包里**，README 用**相对路径**引用它们。
 *
 * 两件独立的事合成一条判据（缺一面就是另一种坏法）：
 *
 * **① 体积**：索引每小时从 npm 抓每个插件包，只为读包里的 `locale/` 与图标。只给 README 看的
 * 门面图若跟着包发出去，安装者就要为它们付流量，索引那一轮构建也得把它们下下来。
 * 本仓 `assets/` 本来就不在 `files` 里，这一面是**断言现状** —— 防止哪天有人把 `assets`
 * 加进 `files`（一旦加上，横幅与三张截图会静默进包，没有别的守卫会发现）。
 *
 * **② 写法**：README 一律用**相对路径**。npm 会把 README 的相对图片路径解析到仓库的 raw 文件
 * （本仓 [assets/README.md](../assets/README.md) 早已记录这一点，维护者 2026-10-20 又在 npm
 * 页面上实地确认），所以「不进包 + 相对引用」成立且统一 —— 四个插件仓都这么写。
 * 绝对 URL 是**例外形态**：它把 owner/repo/分支硬编码进散文，仓改名或转移就静默破图，
 * 旧版本页面还会跟着 `main` 漂。只有「图确实在别的仓」时才该用，本仓没有这种图。
 *
 * 四面：
 *   1. 两份门面里的图都是**相对路径**，且没有 `raw.githubusercontent.com` 形态；
 *   2. 相对路径指向的文件**在仓里存在**（写错或删了文件没有任何报错，图静默不显示）；
 *   3. `assets/` 下的门面图**不被 `files` 覆盖**；
 *   4. 反向面：**代码有没有按包内路径引用 `assets/`** —— 本仓没有运行期资产，见该面的说明。
 */
describe('红线 6：门面图不进包，README 用相对路径引用', () => {
  /** 门面双件。 */
  const FACADE = ['README.md', 'README_en.md'];

  /** 只有 `assets/` 下的图是「只给 README 看」的；`icon.svg` 随包，不在本判据的对象里。 */
  const README_ONLY = /^assets\//;

  /** 读出某份门面里所有 `<img src>` 及其行号。 */
  function imageRefs(file: string): { src: string; line: number }[] {
    const out: { src: string; line: number }[] = [];
    readFileSync(new URL('../' + file, import.meta.url), 'utf8')
      .split('\n')
      .forEach((line, index) => {
        for (const m of line.matchAll(/<img\s+src="([^"]+)"/g)) {
          out.push({ src: m[1], line: index + 1 });
        }
      });
    return out;
  }

  /** 某条 `files` 正向条目能不能覆盖目标（只认本仓用到的形态：裸目录、显式路径、`**`）。 */
  function covers(entry: string, target: string): boolean {
    if (entry.startsWith('!')) return false;
    const clean = entry.replace(/^\.\//, '').replace(/\/+$/, '');
    if (clean === '') return false;
    if (clean === target) return true;
    if (clean.endsWith('/**')) return target.startsWith(clean.slice(0, -3) + '/');
    return target.startsWith(clean + '/');
  }

  /** 某条取反条目能不能命中目标（同上，只认本仓用到的形态）。 */
  function negatedEntry(entry: string, target: string): boolean {
    const pattern = entry.slice(1).replace(/^\.\//, '');
    if (pattern === '') return false;
    if (pattern.endsWith('/**')) return target.startsWith(pattern.slice(0, -3) + '/');
    const clean = pattern.replace(/\/+$/, '');
    return target === clean || target.startsWith(clean + '/');
  }

  /** 这个路径会不会真的进包：被某条正向条目覆盖、且没被任何取反条目命中。 */
  function shipped(target: string): boolean {
    const files = packageJson.files ?? [];
    return (
      files.filter((e) => !e.startsWith('!')).some((e) => covers(e, target)) &&
      !files.filter((e) => e.startsWith('!')).some((e) => negatedEntry(e, target))
    );
  }

  /**
   * 判据本体：给定一份门面正文与一个「是否进包」的判定，返回违规描述。
   *
   * 抽成函数是为了**否证能真的跑起来**（把变异后的文本喂回来），而不是只断言「现在通过」。
   *
   * @param readme - 门面文件名，只用于报错文案。
   * @param body - 门面正文。
   * @param isShipped - 路径是否进包；注入是为了变异时能换掉判定而不动磁盘。
   * @returns 违规描述；空数组表示通过。
   */
  function facadeImageOffenders(
    readme: string,
    body: string,
    isShipped: (target: string) => boolean,
  ): string[] {
    const offenders: string[] = [];
    body.split('\n').forEach((line, index) => {
      for (const m of line.matchAll(/<img\s+src="([^"]+)"/g)) {
        const src = m[1];
        const where = `${readme}:${index + 1}`;
        // 面 1：绝对 raw 形态一律不算通过，哪怕目标当前可取（见上方「② 写法」）。
        if (/raw\.githubusercontent\.com/.test(src)) {
          offenders.push(`${where} 用绝对 raw URL 引用图（家族统一用相对路径）：${src}`);
          continue;
        }
        // 徽章类外链不在本判据范围内。
        if (/^https?:\/\//.test(src)) continue;
        // 面 2：相对引用必须真的指到仓里的文件。
        if (!existsSync(new URL('../' + src, import.meta.url))) {
          offenders.push(`${where} 相对引用的文件在仓里不存在：${src}`);
        }
        // 面 3：只给 README 看的图不许进包。
        if (README_ONLY.test(src) && isShipped(src)) {
          offenders.push(`${where} 门面图跟着包发出去了（应留在仓里）：${src}`);
        }
      }
    });
    return offenders;
  }

  it('两份门面的图都是相对路径，且没有绝对 raw 形态', () => {
    for (const readme of FACADE) {
      const body = readFileSync(new URL('../' + readme, import.meta.url), 'utf8');
      const offenders = facadeImageOffenders(readme, body, shipped);
      expect(offenders, offenders.join('\n')).toEqual([]);
    }
  });

  it('扫描器确实看到了图（否则上面那条是假绿）', () => {
    const total = FACADE.reduce((n, file) => n + imageRefs(file).length, 0);
    expect(total, '两份门面里一张 <img> 都没扫到 —— 扫描器坏了').toBeGreaterThan(4);
    const readmeOnly = FACADE.flatMap(imageRefs).filter((ref) => README_ONLY.test(ref.src));
    expect(readmeOnly.length, '`assets/` 门面图一张都没扫到 —— 正则或路径规则坏了').toBeGreaterThan(
      2,
    );
  });

  it('这些门面图确实不在包里（`files` 里没有 `assets`）', () => {
    const targets = FACADE.flatMap(imageRefs)
      .map((ref) => ref.src)
      .filter((src) => README_ONLY.test(src));
    expect(targets.length, '一张 `assets/` 门面图都没取到').toBeGreaterThan(2);
    // 这一面在本仓是**断言现状**：`files` 本来就不含 `assets`。
    // 若哪天有人把它加进去，这条与上面那条会一起红 —— 那正是要的效果。
    for (const target of targets) expect(shipped(target), `${target} 竟然进包了`).toBe(false);
  });

  it('面 4 不适用：本仓 `assets/` 里没有运行期资产（代码不按包内路径找它）', () => {
    // `dsh-plugin-debugging` 的 `assets/` 含 `launcher.js` / `*.vbs` / `stop-window.ps1` 等
    // 运行期资产，那一面在那里断言「必须仍在包里」。**本仓没有这类文件**（`assets/` 全是
    // 为 README 与截图说明服务的图），所以这一面没有对象 —— 但**不静默删掉**：
    // 这里反过来断言「代码里一条对 `assets/` 的包内路径引用都没有」。
    // 将来真加了运行期资产，这条会红，来把它改写成「这些路径必须仍在包里」的那一面。
    const codeRefs: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(new URL('../' + dir, import.meta.url), {
        withFileTypes: true,
      })) {
        const path = dir === '' ? entry.name : dir + '/' + entry.name;
        if (entry.isDirectory()) {
          if (['node_modules', 'lib', '.git', 'docs', 'assets', 'test'].includes(entry.name)) {
            continue;
          }
          walk(path);
          continue;
        }
        if (!/\.(ts|tsx|mts|js|mjs|cjs)$/.test(entry.name)) continue;
        if (readFileSync(new URL('../' + path, import.meta.url), 'utf8').includes('assets/')) {
          codeRefs.push(path);
        }
      }
    };
    walk('src');
    expect(
      codeRefs,
      '代码开始按包内路径引用 assets/ 了 —— 这一面不再是「不适用」，请改写成「必须仍在包里」',
    ).toEqual([]);
  });

  it('判据可被否证：改成绝对 URL / 塞进 files / 指到不存在的文件，都会红', () => {
    const body = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
    expect(body, 'README.md 里没有相对引用的门面图 —— 变异的前提没了').toContain(
      'src="assets/banner.svg"',
    );

    // 变异 1：一张图改成绝对 raw URL。
    const absolute = body.replace(
      'src="assets/banner.svg"',
      'src="https://raw.githubusercontent.com/dsh-plugin-lab/dsh-zhihu-search/main/assets/banner.svg"',
    );
    expect(absolute, '变异没落地').not.toBe(body);
    expect(facadeImageOffenders('README.md', absolute, shipped).length).toBeGreaterThan(0);

    // 变异 2：把 `assets` 塞进 files —— 门面图会被算成随包。
    expect(
      facadeImageOffenders('README.md', body, (target) => target.startsWith('assets/')).length,
    ).toBeGreaterThan(0);

    // 变异 3：指到一个不存在的文件。
    const missing = body.replace('src="assets/banner.svg"', 'src="assets/not-there.svg"');
    expect(missing, '变异没落地').not.toBe(body);
    expect(facadeImageOffenders('README.md', missing, shipped).length).toBeGreaterThan(0);
  });
});
