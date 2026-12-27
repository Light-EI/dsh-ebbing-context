// 核心层唯一允许依赖的宿主门面。具体接口差异在各适配文件里：
//   session.js           会话日志与投影读口
//   routing.js           路由、子代理身份、系统提示接收者
//   tools.js             工具可见性 / restriction
//   request-failures.js  请求失败事件（按宿主代际分派，解析在 request-*.js）
export { readSessionEvents, readProjection, readTurnOutline } from './session.js'
export {
  readContextWindow,
  readUsedTokens,
  readReservedTokens,
  readInputBudget,
  budgetFromWindow,
  readMeasuredRangeTokens,
  readMeasuredRangeHeuristicTokens,
} from './metrics.js'
export { routeOf, isSubagent, promptAudience } from './routing.js'
export {
  toolVisibilityOf,
  canReadToolIndex,
  readToolIndexNames,
  canRestrictAgentTools,
  restrictAgentTools,
  hasTool,
  isRestrictUnavailable,
} from './tools.js'
export { attachRequestFailures, requestFailureProfile } from './request-failures.js'
