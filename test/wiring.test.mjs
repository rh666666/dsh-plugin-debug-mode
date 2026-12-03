/**
 * test/wiring.test.mjs —— 宿主装配面的守卫：命令、路由、提示词段落。
 *
 * 这三处有一个共同点：**它们的行为是模型看不到的**。命令返回错了指令，模型只会
 * 一头雾水；提示词段落没判空，没进调试模式的会话会被注入"去埋点"；路由返回错了
 * 状态码，面板按钮就静默失效。所以它们必须在没有浏览器、没有真实宿主的情况下可测。
 *
 * [!] 每处 `new DebugService(...)` 都注入自己的 `tempDir`（`createArtifactBase()`）：
 * 产物默认落用户临时目录，而 `node --test` 并行跑多个测试文件——共用真实
 * `%TEMP%/dsh-debug-mode` 会让恢复类断言撞上别的测试文件留下的任务。
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { apply, SECTION_NAME, SECTION_ORDER } from '../lib/index.js'
import { registerDebugCommand, COMMAND_NAME } from '../lib/command.js'
import { ROUTE_PREFIX, registerRoutes } from '../lib/routes.js'
import { DebugService } from '../lib/debug-service.js'
import { debugGuidance, debugSignalGuidance, debugTicketGuidance } from '../lib/prompt.js'
import { createAgent, createArtifactBase, createFakeContext, createWorkspace } from './helpers.mjs'

const SESSION = 'session-aaaa'

/**
 * 造一个假的请求 / 响应，够跑通路由处理器。
 *
 * `done` 必须在工厂里就建好：有些分支（405、400）是**同步**应答的，
 * 在 `deliver()` 里才建 promise 就会永远等下去。
 */
function fakeHttp({ method = 'GET', url = '/', body } = {}) {
  const listeners = new Map()
  let resolveDone
  const done = new Promise((resolve) => { resolveDone = resolve })
  const req = {
    method,
    url,
    on(name, listener) {
      listeners.set(name, listener)
      return req
    },
  }
  const res = {
    statusCode: 200,
    headers: {},
    payload: '',
    setHeader(name, value) {
      this.headers[name] = value
    },
    end(chunk) {
      this.payload = chunk ?? ''
      resolveDone()
    },
  }
  return {
    req,
    res,
    /** 把 body 事件与 end 事件送到处理器上，然后等应答。 */
    async deliver() {
      if (body !== undefined) listeners.get('data')?.(Buffer.from(JSON.stringify(body)))
      listeners.get('end')?.()
      await done
      const payload = res.payload
      let json = null
      try {
        json = payload ? JSON.parse(payload) : null
      } catch {
        // `/stub.js` 返回的是 **JavaScript 源码**，不是 JSON。这里必须容忍纯文本——
        // 严格 parse 会让"脚本内容"这条路一走就抛 SyntaxError（那是测试替身的锅，不是路由的）。
        json = null
      }
      return { status: res.statusCode, json, payload, headers: res.headers }
    },
  }
}

test('debugGuidance：无任务必须返回空串（否则没进调试的会话也会收到"去埋点"）', () => {
  assert.equal(debugGuidance(null), '')
  assert.equal(debugGuidance({}), '')

  // 地址块是这一段存在的关键：注入段是唯一每次模型调用都在的文本，
  // 而 dsh_debug_start 的返回值只出现一次（实测：Agent 反问"摄入路径是什么"）。
  const withEndpoint = debugGuidance({
    hash: 'deadbeef',
    round: 1,
    status: 'active',
    endpoint: 'http://127.0.0.1:19387/dsh-debug-mode/probe?h=deadbeef',
    logPath: '/repo/.dsh/debug-mode/tasks/deadbeef/deadbeef.log',
    probeStubPath: '/repo/.dsh/debug-mode/tasks/deadbeef/runtime/probe.mjs',
    browserStubPath: '/repo/.dsh/debug-mode/tasks/deadbeef/runtime/probe.browser.js',
    httpGuidePath: '/repo/.dsh/debug-mode/tasks/deadbeef/runtime/probe.http.md',
    guidePath: '/repo/.dsh/debug-mode/tasks/deadbeef/AGENT-PROBE-GUIDE.md',
  })
  assert.ok(withEndpoint.includes('http://127.0.0.1:19387/dsh-debug-mode/probe?h=deadbeef'))
  assert.match(withEndpoint, /照抄/)
  assert.match(withEndpoint, /POST/)
  assert.match(withEndpoint, /GET/)
  assert.ok(withEndpoint.includes('probe.http.md'))
  assert.ok(withEndpoint.includes('deadbeef.log'))

  // (*)(*) 本次修复的核心：**光是给一个拼好的 URL 不够**。
  // 实测里 Agent 知道 origin（宿主把 Web GUI 地址写在它自己的系统提示里）、
  // 也知道哈希，却不知道中间那段**路由路径**，只能反问「这里的 <路径> 是什么」。
  // 所以路径形状必须在两种情况下都写得一清二楚。
  const pathPattern = /POST <宿主地址>\/dsh-debug-mode\/probe\?h=deadbeef/

  // 降级：拿不到宿主地址时，**路径形状照样要给**（这才是"自己拼得出来"的前提）。
  const noEndpoint = debugGuidance({ hash: 'deadbeef', round: 1, status: 'active', endpoint: null })
  assert.match(noEndpoint, pathPattern, '拿不到地址时更要给出路径形状')
  assert.match(noEndpoint, /路径是固定的/)
  assert.match(noEndpoint, /查询串/, '要说明哈希走查询串而不是路径段（Agent 最容易猜错的地方）')
  assert.match(noEndpoint, /系统提示里那个/)
  assert.match(noEndpoint, /HTTP 通道无法自动给出地址/)
  assert.ok(!/摄入端点（\*\*首选\*\*）/.test(noEndpoint), '拿不到地址时不该把它写成"首选"')
  // 降级要**整段一致**：不能地址块说不通、后面的纪律还在推荐 HTTP 端点自检。
  assert.ok(!/优先走 HTTP 端点/.test(noEndpoint), '拿不到地址时纪律里也不该再推荐 HTTP')
  assert.ok(!/先 GET 一次端点自检/.test(noEndpoint), '"GET 自检"对拿不到地址的情况没有意义')

  // 有地址时同样要有路径形状（URL 丢了也拼得回来）。
  assert.match(withEndpoint, pathPattern, '有地址时也要给路径形状')
  assert.ok(withEndpoint.includes('/dsh-debug-mode/probe'), '路由路径必须字面出现')

  // 条件块必须**按行**拼进去，不能被 join 变成"A,B"（逗号会留在正文里）。
  assert.ok(!/，,/.test(noEndpoint) && !/；,/.test(noEndpoint), 'join 把嵌套数组 stringify 了')
  assert.ok(!/；,/.test(withEndpoint), '有端点那一支同样不许粘连')

  const text = debugGuidance({ hash: 'deadbeef', round: 1, status: 'active' })
  assert.match(text, /deadbeef/)
  assert.match(text, /只读取证轮/, '第 1 轮必须明说"本轮不许改代码"')

  const second = debugGuidance({ hash: 'deadbeef', round: 2, status: 'active' })
  assert.match(second, /先按假设改代码/)
  assert.ok(!/只读取证轮/.test(second), '第 2 轮起不该再说"不许改代码"')
})

test('/debug 命令：签票 + 把**用户原话**开成一轮对话（指令走 systemPrompt 注入，不进消息）', async () => {
  const workspace = await createWorkspace({ 'src/app.js': 'export const a = 1\n' })
  const art = await createArtifactBase()
  const fake = createFakeContext({ cwd: workspace.root })
  const service = new DebugService(fake.ctx, { logger: fake.ctx.logger, tempDir: art.base })
  try {
    registerDebugCommand(fake.ctx, service)
    assert.equal(fake.commands.length, 1)
    assert.equal(fake.commands[0].name, COMMAND_NAME)
    assert.equal(fake.commands[0].name, 'debug')
    assert.ok(fake.commands[0].input?.hint, '命令必须声明输入提示，否则用户不知道能写什么')

    const agent = createAgent({ id: SESSION, cwd: workspace.root })
    assert.equal(fake.prompts.length, 0)
    const result = await fake.commands[0].handler({
      agent,
      rawInput: '  点了保存列表不刷新\n',
      commandId: 'c1',
      attachments: [],
    })

    // ① 返回值是**给人看的**短句：命令的 text 永远不会送到模型那里
    //（已核实 dsh-commands 的 execute：without sending it to the model）。
    assert.equal(result.kind, 'success')
    assert.match(result.text, /已进入调试模式/)
    assert.match(result.text, /本轮已开始/)

    // ② 真正让 Agent 动起来的是这一轮投递，而它的内容**就是用户的原话**。
    // 这是本次修复的核心：指令不再以用户消息的形态出现（那会在对话里伪造一段
    // 用户"没说过"的话，还把描述埋在引用块里）。形态对齐 Plan 模式：
    // 模式态走 section、用户输入走消息。
    assert.equal(fake.prompts.length, 1, '必须开出一轮对话，否则用户敲完命令什么都不会发生')
    const turn = fake.prompts[0]
    assert.equal(turn.sessionId, SESSION)
    assert.equal(turn.mode, 'queue', 'queue = 空闲时开一轮、忙时排队；steer 只在运行中有效')
    assert.ok(turn.requestId, 'requestId 是宿主的幂等键，必须给')
    assert.equal(turn.content.length, 1, '一轮里只该有那一条用户消息')
    // 逐字相等（只 trim 首尾空白）：中间一个字符都不许被改写。
    assert.equal(turn.content[0].text, '点了保存列表不刷新')
    // 插件指令一个字都不许混进用户消息：它现在住在 systemPrompt 里。
    assert.doesNotMatch(turn.content[0].text, /dsh_debug_start/)
    assert.doesNotMatch(turn.content[0].text, /debug-mode/)
    assert.doesNotMatch(turn.content[0].text, /门票|这一轮就是完整的请求/)

    // 票据确实签出来了（`start` 的硬校验靠它，与消息内容无关）。
    const ticket = await service.peekTicket(SESSION, workspace.root)
    assert.ok(ticket && ticket.text === '点了保存列表不刷新')

    // 没写描述时**不投递**（不伪造一条用户发言），如实告诉用户下一步。
    const noText = createFakeContext({ cwd: workspace.root })
    const service2 = new DebugService(noText.ctx, { logger: noText.ctx.logger, tempDir: art.base })
    registerDebugCommand(noText.ctx, service2)
    const empty = await noText.commands[0].handler({
      agent: createAgent({ id: 'session-empty', cwd: workspace.root }),
      rawInput: '   ',
    })
    assert.equal(empty.kind, 'success')
    assert.match(empty.text, /直接描述现象|直接在输入框里说现象/)
    assert.equal(noText.prompts.length, 0, '空描述不能凭空开一轮（宿主也拒绝空内容）')
    // 票照签：用户下一条消息就是描述。
    assert.ok(await service2.peekTicket('session-empty', workspace.root))

    // 已有活跃任务时，命令必须拒绝并点名既有哈希。
    await service.start({ sessionId: SESSION, goal: 'g', workspace: workspace.root })
    const second = await fake.commands[0].handler({ agent, rawInput: '再来一次' })
    assert.equal(second.kind, 'error')
    assert.match(second.text, /不要新开第二个任务/)
    assert.equal(fake.prompts.length, 1, '被拒绝时不该投递任何东西')
  } finally {
    await workspace.cleanup()
    await art.cleanup()
  }
})

test('/debug 投递失败时必须如实说，并告诉用户"直接发描述就能继续"（票据已签好）', async () => {
  const workspace = await createWorkspace({ 'src/app.js': 'export const a = 1\n' })
  const art = await createArtifactBase()
  const fake = createFakeContext({ cwd: workspace.root })
  // 宿主拒绝投递（比如会话正在关闭）。
  fake.ctx.sessionController.prompt = async () => {
    throw new Error('agent-busy')
  }
  const service = new DebugService(fake.ctx, { logger: fake.ctx.logger, tempDir: art.base })
  try {
    registerDebugCommand(fake.ctx, service)
    const result = await fake.commands[0].handler({
      agent: createAgent({ id: SESSION, cwd: workspace.root }),
      rawInput: '保存后列表不刷新',
    })
    // 绝不能报"已开始"然后让用户干等——那正是这次要修掉的老毛病。
    assert.equal(result.kind, 'error')
    assert.match(result.text, /没能自动开始这一轮/)
    assert.match(result.text, /直接发送/, '要给出可执行的下一步')
    // 票据仍然有效：用户发出描述后 /debug 的意图还在。
    const ticket = await service.peekTicket(SESSION, workspace.root)
    assert.ok(ticket && ticket.text === '保存后列表不刷新')
  } finally {
    await workspace.cleanup()
    await art.cleanup()
  }
})

test('debugSignalGuidance：两支正文各自说清该做什么，且都不含用户原话', () => {
  const closing = debugSignalGuidance({ verdict: 'resolved', hash: 'deadbeef', anytime: false })
  assert.match(closing, /用户表态：问题已解决/)
  assert.match(closing, /dsh_debug_end/)
  assert.match(closing, /git checkout/, '收尾段必须明令禁止整体回滚')
  assert.ok(!/假装验证过/.test(closing), '正常窗口里不该带"别假装验证过"（那是 anytime 才需要的）')

  const chipClosing = debugSignalGuidance({ verdict: 'resolved', hash: 'deadbeef', anytime: true })
  assert.match(chipClosing, /verified/)
  assert.match(chipClosing, /假装验证过/)

  const again = debugSignalGuidance({ verdict: 'reproduced', hash: 'deadbeef', round: 2 })
  assert.match(again, /第 2 轮/)
  assert.match(again, /dsh_debug_read/)
  assert.match(again, /dsh_debug_continue/)
  assert.match(again, /日志完整保留/, '复现信号必须点明日志还在（历史上写反过）')
  // 两支都要重复"复现是用户的事"：这条纪律不能因为换了分支就消失。
  assert.match(closing, /复现是用户的事/)
  assert.match(again, /复现是用户的事/)
  // 指令里不得出现用户输入的任何片段（它是注入段，不是用户消息）。
  assert.ok(!closing.includes('deadbeef的额外文本'))
})

test('debugTicketGuidance：持票期的指令正文（不含用户描述、A/B 两条路、有效期）', () => {
  const withText = debugTicketGuidance({ expiresInMinutes: 30, hasUserText: true })
  assert.match(withText, /调试模式/)
  assert.match(withText, /dsh_debug_start/)
  assert.match(withText, /不要调用 `dsh_debug_start`/, '必须告诉 Agent"一眼看出根因就别进调试"')
  assert.match(withText, /30 分钟/)
  assert.match(withText, /原样抄用户那条消息/)
  assert.match(withText, /dsh_debug_continue/, '已有任务时要指向 continue 而不是新开')
  assert.ok(!/没有写描述/.test(withText), '用户写了描述时不该再说"没写描述"')

  // 空描述那一支：要求它先问清现象，而不是猜。
  const noText = debugTicketGuidance({ expiresInMinutes: 30, hasUserText: false })
  assert.match(noText, /没有写描述/)
  assert.match(noText, /问清现象/)

  // 条件块必须按行拼进去，不能被 join 变成"A,B"。
  assert.ok(!/；,/.test(withText) && !/，,/.test(noText))
})

test('路由：/state 无任务也要 200；缺参数 400；/resolve 未知 hash 404；非 POST 405', async () => {
  const workspace = await createWorkspace({ 'src/app.js': 'export const a = 1\n' })
  const art = await createArtifactBase()
  const fake = createFakeContext({ cwd: workspace.root })
  const service = new DebugService(fake.ctx, { logger: fake.ctx.logger, tempDir: art.base })
  try {
    registerRoutes(fake.ctx, service)
    // 顺序即契约：`/probe` 在 `/stub.js` **之前**，两个用户信号在最后。
    assert.deepEqual(fake.routes.map((route) => route.path), [
      `${ROUTE_PREFIX}/state`,
      `${ROUTE_PREFIX}/board`,
      `${ROUTE_PREFIX}/probe`,
      `${ROUTE_PREFIX}/stub.js`,
      `${ROUTE_PREFIX}/resolve`,
      `${ROUTE_PREFIX}/reproduce`,
    ])
    assert.equal(fake.routes.length, 6, '浏览器桩让路由总数从 5 变成 6')
    assert.ok(fake.routes.every((route) => route.kind === 'exact'))

    const state = fake.routes.find((route) => route.path.endsWith('/state'))
    const noTask = fakeHttp({ url: `${ROUTE_PREFIX}/state?sessionId=${SESSION}` })
    state.handler(noTask.req, noTask.res)
    const noTaskResult = await noTask.deliver()
    assert.equal(noTaskResult.status, 200, '没有任务不是错误，面板靠这个区分"空"与"故障"')
    assert.deepEqual(noTaskResult.json, { task: null })
    assert.equal(noTaskResult.headers['Cache-Control'], 'no-store')

    const missing = fakeHttp({ url: `${ROUTE_PREFIX}/state` })
    state.handler(missing.req, missing.res)
    assert.equal((await missing.deliver()).status, 400)

    const resolve = fake.routes.find((route) => route.path.endsWith('/resolve'))
    const wrongMethod = fakeHttp({ method: 'GET', url: `${ROUTE_PREFIX}/resolve` })
    resolve.handler(wrongMethod.req, wrongMethod.res)
    assert.equal((await wrongMethod.deliver()).status, 405)

    const unknownHash = fakeHttp({ method: 'POST', url: `${ROUTE_PREFIX}/resolve`, body: { hash: 'ffffffff' } })
    resolve.handler(unknownHash.req, unknownHash.res)
    const unknown = await unknownHash.deliver()
    assert.equal(unknown.status, 404)
    assert.match(unknown.json.text, /没有哈希为 ffffffff 的任务/)

    const badBody = fakeHttp({ method: 'POST', url: `${ROUTE_PREFIX}/resolve` })
    resolve.handler(badBody.req, badBody.res)
    assert.equal((await badBody.deliver()).status, 400)
  } finally {
    await workspace.cleanup()
    await art.cleanup()
  }
})

test('路由 GET /stub.js：活跃任务 200 + JS + 烘死的哈希与端点；未知 404；已关闭 409；非 GET 405', async () => {
  const workspace = await createWorkspace({ 'src/app.js': 'export const a = 1\n' })
  const art = await createArtifactBase()
  // 桩里要烘死一个**绝对摄入端点**，所以这里必须让宿主地址是已知的（端口 19387）。
  // 同时把 `DSH_WEB_URL` 收起来：它是 endpointBase() 的第一来源，留着它这条断言
  // 就会随"跑测试的机器有没有设这个变量"而飘。
  const fake = createFakeContext({ cwd: workspace.root, webPort: 19387 })
  const service = new DebugService(fake.ctx, { logger: fake.ctx.logger, tempDir: art.base })
  const previousWebUrl = process.env.DSH_WEB_URL
  delete process.env.DSH_WEB_URL
  try {
    registerRoutes(fake.ctx, service)
    await service.issueTicket({ sessionId: SESSION, text: 'x', workspace: workspace.root })
    const started = await service.start({ sessionId: SESSION, goal: 'x', workspace: workspace.root })
    assert.equal(started.ok, true, started.text)

    const route = fake.routes.find((item) => item.path === `${ROUTE_PREFIX}/stub.js`)
    assert.ok(route, '必须注册 /stub.js 路由')

    // 这条路存在的理由：产物住在**用户临时目录**里，项目的 dev server 看不见那个文件，
    // 页面唯一的引法就是让宿主即时渲染并伺服它。
    const live = fakeHttp({ method: 'GET', url: `${ROUTE_PREFIX}/stub.js?h=${started.hash}` })
    route.handler(live.req, live.res)
    const liveResult = await live.deliver()
    assert.equal(liveResult.status, 200)
    assert.match(liveResult.headers['Content-Type'], /javascript/, '必须是脚本的 MIME，否则 <script src> 会被拒')
    assert.equal(liveResult.headers['Cache-Control'], 'no-store', '换了任务就该立刻生效，不能被缓存骗到')
    // 正文是**即时渲染**的：哈希与摄入端点都必须烘死在里面（不是读磁盘上的副本）。
    assert.ok(String(liveResult.payload).includes(started.hash), '桩里必须烘死任务哈希')
    assert.ok(String(liveResult.payload).includes(service.probeEndpoint(started.hash)),
      '桩里必须烘死摄入端点（页面 file:// 下相对路径到不了宿主）')
    assert.ok(!String(liveResult.payload).includes('__DSH_ENDPOINT__'), '锚点必须被替换')

    const unknown = fakeHttp({ method: 'GET', url: `${ROUTE_PREFIX}/stub.js?h=ffffffff` })
    route.handler(unknown.req, unknown.res)
    assert.equal((await unknown.deliver()).status, 404, '未知哈希不能给出一份能用的桩')

    const wrongMethod = fakeHttp({ method: 'POST', url: `${ROUTE_PREFIX}/stub.js?h=${started.hash}` })
    route.handler(wrongMethod.req, wrongMethod.res)
    assert.equal((await wrongMethod.deliver()).status, 405)

    // 收尾之后同一个哈希必须**不再给出一份能用的桩**：`end` 把任务目录删了、也把它从
    // 任务表里摘了，所以诚实的答案是 **404（"这个哈希不存在了"）**——而不是 409
    // （"任务已结束"那条分支只在任务还在内存里、状态已是 closed 的瞬间成立）。
    // 页面此时拿到的是脚本加载失败，控制台会响——那正是我们要的：它不该再往回发探针了。
    await service.report({ sessionId: SESSION, workspace: workspace.root, analysis: 'ok' })
    await service.resolve({ hash: started.hash, sessionId: SESSION })
    await service.end({ sessionId: SESSION, workspace: workspace.root, summary: '收工' })
    const closed = fakeHttp({ method: 'GET', url: `${ROUTE_PREFIX}/stub.js?h=${started.hash}` })
    route.handler(closed.req, closed.res)
    const closedResult = await closed.deliver()
    assert.equal(closedResult.status, 404)
    assert.match(closedResult.json.reason, /没有哈希/)
  } finally {
    if (previousWebUrl === undefined) delete process.env.DSH_WEB_URL
    else process.env.DSH_WEB_URL = previousWebUrl
    await workspace.cleanup()
    await art.cleanup()
  }
})

test('无 Peer 的通道：/probe 与 /stub.js 匿名准入，投递与 GET 自检都通；面板三条仍要求认证', async () => {
  const workspace = await createWorkspace({ 'src/app.js': 'export const a = 1\n' })
  const art = await createArtifactBase()
  const fake = createFakeContext({ cwd: workspace.root, webPort: 19387 })
  const service = new DebugService(fake.ctx, { logger: fake.ctx.logger, tempDir: art.base })
  const previousWebUrl = process.env.DSH_WEB_URL
  delete process.env.DSH_WEB_URL
  try {
    registerRoutes(fake.ctx, service)
    await service.issueTicket({ sessionId: SESSION, text: 'x', workspace: workspace.root })
    const started = await service.start({ sessionId: SESSION, goal: 'x', workspace: workspace.root })
    assert.equal(started.ok, true, started.text)

    const byPath = (path) => fake.routes.find((route) => route.path === `${ROUTE_PREFIX}${path}`)
    // 宿主对没有声明 auth 的路由按 `required` 处理：没有 Peer 就不进 handler（401/503）。
    // 探针通道的调用方（跨源页面、file://、外部进程）都没有 DSH 凭据，所以放行与否
    // 只由这里的声明决定。
    assert.equal(byPath('/probe').auth, 'anonymous')
    assert.equal(byPath('/stub.js').auth, 'anonymous')
    for (const path of ['/state', '/board', '/resolve', '/reproduce']) {
      assert.equal(byPath(path).auth, undefined, `${path} 是面板路由，必须保持默认 required`)
    }

    // 不传 handler 的第三个参数 = 没有准入 Peer；处理逻辑照样要走完。
    const post = fakeHttp({
      method: 'POST',
      url: `${ROUTE_PREFIX}/probe?h=${started.hash}`,
      body: { probe: 'buggy-demo.html:9:add' },
    })
    byPath('/probe').handler(post.req, post.res)
    const ingested = await post.deliver()
    assert.equal(ingested.status, 200)
    assert.equal(ingested.json.accepted, 1, '无 Peer 也要能把记录投进来')

    const selfCheck = fakeHttp({ method: 'GET', url: `${ROUTE_PREFIX}/probe?h=${started.hash}` })
    byPath('/probe').handler(selfCheck.req, selfCheck.res)
    const checked = await selfCheck.deliver()
    assert.equal(checked.status, 200, 'GET 自检是投递方唯一的依据，必须在无凭据通道上可用')
    assert.equal(checked.json.ok, true)
    assert.equal(checked.json.httpRecords, 1)

    const stub = fakeHttp({ method: 'GET', url: `${ROUTE_PREFIX}/stub.js?h=${started.hash}` })
    byPath('/stub.js').handler(stub.req, stub.res)
    assert.equal((await stub.deliver()).status, 200, '<script src> 取桩同样不带凭据')
  } finally {
    if (previousWebUrl === undefined) delete process.env.DSH_WEB_URL
    else process.env.DSH_WEB_URL = previousWebUrl
    await workspace.cleanup()
    await art.cleanup()
  }
})

test('路由：/reproduce 把用户选择变成 Agent 的下一轮输入（并保持幂等）', async () => {
  const workspace = await createWorkspace({ 'src/app.js': 'export const a = 1\n' })
  const art = await createArtifactBase()
  const fake = createFakeContext({ cwd: workspace.root })
  const service = new DebugService(fake.ctx, { logger: fake.ctx.logger, tempDir: art.base })
  try {
    registerRoutes(fake.ctx, service)
    await service.issueTicket({ sessionId: SESSION, text: 'x', workspace: workspace.root })
    const started = await service.start({ sessionId: SESSION, goal: 'x', workspace: workspace.root })
    await service.report({ sessionId: SESSION, workspace: workspace.root, analysis: '第一轮' })

    const reproduce = fake.routes.find((route) => route.path.endsWith('/reproduce'))
    const call = () => {
      const http = fakeHttp({
        method: 'POST',
        url: `${ROUTE_PREFIX}/reproduce`,
        body: { hash: started.hash, sessionId: SESSION, note: '只在切换标签页后复现' },
      })
      reproduce.handler(http.req, http.res)
      return http.deliver()
    }

    const first = await call()
    assert.equal(first.status, 200)
    assert.equal(first.json.ok, true)
    assert.equal(first.json.delivered, true)
    assert.equal(fake.prompts.length, 1)
    // 用户补的那句话就是这一轮的全部内容；指令改由 systemPrompt 注入。
    assert.equal(fake.prompts[0].content[0].text, '只在切换标签页后复现')
    assert.equal(fake.prompts[0].content.length, 1)
    assert.ok(!/dsh_debug_read/.test(fake.prompts[0].content[0].text), '指令不许混进用户消息')

    const second = await call()
    assert.equal(second.status, 200)
    assert.equal(second.json.duplicate, true)
    assert.equal(fake.prompts.length, 1, '重复点击绝不能产生第二次 prompt')
  } finally {
    await workspace.cleanup()
    await art.cleanup()
  }
})

test('自检脚本能跑通并给出退出码 0（矩阵 / 不变量 / 三处一致性三道都要绿）', async () => {
  const { spawnSync } = await import('node:child_process')
  const { dirname, join } = await import('node:path')
  const { fileURLToPath } = await import('node:url')
  const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
  const script = join(repoRoot, 'scripts', 'probe-selfcheck.mjs')

  const result = spawnSync(process.execPath, [script, '--json'], { encoding: 'utf8', cwd: repoRoot })
  if (result.status !== 0) {
    // 失败时再跑一遍人类可读的那份，把表格打出来——只看到退出码没法定位。
    const readable = spawnSync(process.execPath, [script], { encoding: 'utf8', cwd: repoRoot })
    assert.fail(`自检脚本退出码 ${result.status}\n${readable.stdout}\n${result.stderr}`)
  }

  const summary = JSON.parse(result.stdout)
  // 矩阵不许被削薄：每一条都对应一次实测踩过的坑。
  assert.ok(summary.rows.length >= 10, `矩阵只剩 ${summary.rows.length} 条`)
  assert.deepEqual(summary.rows.filter((row) => row.failures.length > 0), [], '有不合格的边界用例')
  assert.ok(summary.invariants.every((item) => item.ok), '协议不变量有失败项')
  assert.ok(summary.parity.length >= 3, '三处实现一致性至少要真比过 3 条')
  assert.ok(summary.parity.every((item) => item.ok), '三处实现出现了不一致')
})

test('apply 装配：一个命令 + 六条路由；每个 agent 拿到 5 个工具与一个"按需非空"的提示词段落', async () => {
  const workspace = await createWorkspace({ 'src/app.js': 'export const a = 1\n' })
  const art = await createArtifactBase()
  const fake = createFakeContext({ cwd: workspace.root })
  // `apply(ctx)` 只接受 ctx（它自己没有 tempDir 参数），所以这里只能从**环境变量**
  // 把产物根指到本次测试自己的目录里：`/debug` 签票会把票据落盘，让它掉进真实
  // `%TEMP%/dsh-debug-mode` 就是给并行测试留一个"偶尔才红"的坑。
  const previousTmp = process.env.DSH_DEBUG_MODE_TMP
  process.env.DSH_DEBUG_MODE_TMP = art.base
  try {
    const service = apply(fake.ctx)
    assert.equal(fake.commands.length, 1)
    // 6 = state / board / probe / stub.js / resolve / reproduce。
    assert.equal(fake.routes.length, 6)
    // 路由表挂在进程级 webServer 上：注册必须由 fiber 的 effect 持有，
    // 否则插件重载时同一条路径会撞上上一次残留的注册。
    assert.deepEqual(fake.effects, ['debug-mode:routes'])

    // 装配时还没有 agent：既没有全局兜底注册，也没有凭空造段落。
    assert.equal(fake.toolRegistrations.length, 0)
    assert.equal(fake.sections.length, 0)

    fake.emit('agent/created', { agent: createAgent({ id: SESSION, cwd: workspace.root, mountCtx: fake.ctx }) })
    assert.equal(fake.toolRegistrations.length, 5, '工具必须注册到该会话的作用域里')
    assert.equal(fake.sections.length, 1)

    const section = fake.sections[0]
    assert.equal(section.name, SECTION_NAME)
    assert.equal(section.order, SECTION_ORDER)
    assert.equal(typeof section.text, 'function', 'text 必须是 thunk')
    assert.equal(section.text({}), '', '没有活跃任务也没有门票时必须注入空串')

    // (*) 本次改动的核心：**持票期**就该有正文——调试指令不再以用户消息的形态出现，
    // 它必须由这一段承载（否则 /debug 之后模型什么都拿不到，又回到"要用户补一句开始"）。
    await service.issueTicket({ sessionId: SESSION, text: '音频解码偶尔崩', workspace: workspace.root })
    const ticketed = section.text({})
    assert.match(ticketed, /持票中/, '持票期必须有指令正文')
    assert.match(ticketed, /dsh_debug_start/)
    assert.match(ticketed, /不要调用 `dsh_debug_start`/, 'A/B 两条路要在注入段里')
    assert.ok(!ticketed.includes('音频解码偶尔崩'), '用户描述不进注入段（它就是那条用户消息）')
    assert.equal(typeof ticketed, 'string', 'thunk 必须同步返回字符串，不能是 Promise')

    // 过期的票等于没有票：注入段必须自己收回去（否则 30 分钟后的每一轮都还写着"已授权"）。
    const liveTicket = service.tickets.get(SESSION)
    const issuedAt = liveTicket.issuedAt
    liveTicket.issuedAt = Date.now() - 31 * 60 * 1000
    assert.equal(section.text({}), '', '过期票据不该再注入指令')
    liveTicket.issuedAt = issuedAt
    assert.match(section.text({}), /持票中/)

    const started = await service.start({ sessionId: SESSION, goal: '音频解码偶尔崩', workspace: workspace.root })
    const withTask = section.text({})
    assert.match(withTask, /调试模式/)
    assert.ok(!/持票中/.test(withTask), '建任务之后票据被消费，段落必须换成任务态')
    assert.equal(withTask.includes('deadbeef'), false)
    assert.match(withTask, /任务 [0-9a-f]{8}/, '任务活跃时必须真的给出准则')

    // (*) 注入段是**唯一每轮都在**的文本，所以本任务的具体地址必须在里面。
    // 否则上下文一压缩，Agent 就变成"知道该用 HTTP 端点、却不知道地址"——
    // 实测事故就是它反问「摄入路径是什么」。
    assert.match(withTask, /本任务的地址/, '地址块必须在注入段里')
    const paths = service.pathsOf(service.tasks.get(SESSION))
    assert.ok(withTask.includes(paths.log), '日志路径必须每轮都在')
    assert.match(withTask, /显示被省略|直接读这个文件/, '日志路径旁边要说明可以直接读文件')
    assert.ok(withTask.includes(paths.stub), '文件桩路径也要在')
    const endpoint = service.probeEndpoint(started.hash)
    if (endpoint) {
      assert.ok(withTask.includes(endpoint), '注入段必须带上完整的摄入端点 URL')
      assert.ok(withTask.includes(paths.httpGuide), '多语言片段路径也要在')
    } else {
      // 连端口都拿不到时必须**如实降级**，但仍然要给出路径形状让 Agent 自己拼。
      assert.match(withTask, /HTTP 通道无法自动给出地址/)
      assert.match(withTask, /POST <宿主地址>\/dsh-debug-mode\/probe\?h=/)
    }

    // 会话事件 → 状态自动迁移。
    await service.report({ sessionId: SESSION, workspace: workspace.root, analysis: '交卷' })
    assert.equal(service.tasks.get(SESSION).status, 'awaiting-user')
    fake.emit('session/event', { header: { id: SESSION } }, { type: 'user/message' })
    assert.equal(service.tasks.get(SESSION).status, 'active')

    // [!] 用户表态那一支：段落必须换成"该收尾了"，而**用户消息里只有他自己那句话**。
    await service.report({ sessionId: SESSION, workspace: workspace.root, analysis: '交卷' })
    const beforeVerdict = fake.prompts.length
    await service.resolve({ hash: started.hash, sessionId: SESSION })
    const closing = section.text({})
    assert.match(closing, /用户表态：问题已解决/, '表态后注入段必须讲收尾，而不是继续讲埋点')
    assert.match(closing, /dsh_debug_end/)
    assert.ok(!/只读取证轮/.test(closing), '收尾那一支不该再讲取证纪律')
    // 投出去的那条用户消息 = 按钮文案本身（用户没补话）。
    assert.equal(fake.prompts.length, beforeVerdict + 1)
    assert.equal(fake.prompts.at(-1).content[0].text, '问题已解决')
    // 收尾完成后段落回到空串。
    await service.end({ sessionId: SESSION, workspace: workspace.root, summary: '收工' })
    assert.equal(section.text({}), '')
  } finally {
    if (previousTmp === undefined) delete process.env.DSH_DEBUG_MODE_TMP
    else process.env.DSH_DEBUG_MODE_TMP = previousTmp
    await workspace.cleanup()
    await art.cleanup()
  }
})

test('apply 在拿不到 agent 作用域时退化为一次全局注册，并且只退一次', async () => {
  const workspace = await createWorkspace({ 'src/app.js': 'export const a = 1\n' })
  const art = await createArtifactBase()
  const fake = createFakeContext({ cwd: workspace.root })
  const injected = []
  fake.ctx.inject = (keys, callback) => {
    injected.push(keys)
    callback(fake.ctx)
    return () => undefined
  }
  const previousTmp = process.env.DSH_DEBUG_MODE_TMP
  process.env.DSH_DEBUG_MODE_TMP = art.base
  try {
    apply(fake.ctx)
    // 没有任何可挂载的 agent.ctx。
    const legacy = { id: SESSION, session: { header: { id: SESSION, cwd: workspace.root } } }
    fake.emit('agent/created', { agent: legacy })
    fake.emit('agent/created', { agent: { ...legacy, id: 'session-bbbb' } })
    assert.equal(injected.length, 1, '兜底只能注册一次，否则会重复注册五个工具')
    assert.equal(fake.toolRegistrations.length, 5)
    assert.ok(fake.warnings.some((message) => /退化为全局注册/.test(message)), '降级必须说出来')
  } finally {
    if (previousTmp === undefined) delete process.env.DSH_DEBUG_MODE_TMP
    else process.env.DSH_DEBUG_MODE_TMP = previousTmp
    await workspace.cleanup()
    await art.cleanup()
  }
})

test('reproduce 在任务已结束后返回 409（面板不会因为过期的 hash 反复失败）', async () => {
  const workspace = await createWorkspace({ 'src/app.js': 'export const a = 1\n' })
  const art = await createArtifactBase()
  const fake = createFakeContext({ cwd: workspace.root })
  const service = new DebugService(fake.ctx, { logger: fake.ctx.logger, tempDir: art.base })
  try {
    registerRoutes(fake.ctx, service)
    const result = await service.reproduce({ hash: 'deadbeef', sessionId: SESSION })
    assert.equal(result.ok, false)
    assert.equal(result.code, 404)

    await service.issueTicket({ sessionId: SESSION, text: 'x', workspace: workspace.root })
    const started = await service.start({ sessionId: SESSION, goal: 'x', workspace: workspace.root })
    const wrongSession = await service.resolve({ hash: started.hash, sessionId: 'session-other' })
    assert.equal(wrongSession.ok, false)
    assert.equal(wrongSession.code, 403, 'A 会话的任务不许被 B 会话关掉')

    // 不在 awaiting-user 窗口里也不接受（active 时用户抢答）。
    const tooEarly = await service.resolve({ hash: started.hash, sessionId: SESSION })
    assert.equal(tooEarly.ok, false)
    assert.equal(tooEarly.code, 409)
  } finally {
    await workspace.cleanup()
    await art.cleanup()
  }
})
