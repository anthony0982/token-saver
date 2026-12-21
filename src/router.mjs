// Zero-latency local task-complexity classifier for the UserPromptSubmit hook.
//
// Picks a model tier from the user's prompt so that:
//   - subagents launched via `task` automatically use the tier's model;
//   - the main agent can remind the user when the active main-chat model is overkill or too weak.
//
// Runs locally with no LLM call, so classification itself costs $0 and < 1 ms.

export const DEFAULT_MODELS = {
  simple: "gpt-6.1-terra",
  standard: "gemini-4-neon",
  complex: "claude-fable-5.2",
};

const COMPLEX_PATTERNS = [
  /架构|重构|系统设计|技术方案|拆分服务|分布式|高并发|并发|竞态|死锁|内存泄漏|性能瓶颈|性能优化|安全审计|漏洞|根因分析|深层原因/,
  /一直修不好|还是报错|反复失败|彻底排查|全面审计|多模块|跨模块|迁移方案/,
  /\b(architect(ure)?|refactor|system design|distributed|concurrency|race condition|deadlock|memory leak|security audit|vulnerability|root cause|migration plan|performance bottleneck)\b/i,
];

const MECHANICAL_PATTERNS = [
  /改文案|改文字|改字号|改颜色|改色值|改间距|加一列|加个字段|补注释|改名|重命名|格式化|搬运|对齐另一端|照着.*写/,
  /\b(rename|typo|copy tweak|format|add a column|add field|port to (ios|android))\b/i,
];

const CODING_PATTERNS = [
  /写一个|实现|新增|加上|添加|修改|改成|修复|修一下|重构|优化|部署|升级|删除|接入|集成|写测试|补测试|调优|开发|做个|做一个|帮我做/,
  /\b(implement|add|create|build|fix|bug|edit|update|write|deploy|upgrade|integrate|test|migrate|optimize|develop)\b/i,
];

const SIMPLE_PATTERNS = [
  /^(再?看看|查一下|看一下|帮我看|什么意思|是什么|为什么|为啥|怎么用|解释|总结|翻译|列出|状态|进度|有多少|确认一下)/,
  /^(explain|what is|why|how to|status|summary|summarize|translate|list|check|show me)\b/i,
];

/** Classify a user prompt into { tier, model, reason }. */
export function classifyPrompt(prompt, models = DEFAULT_MODELS) {
  const text = String(prompt ?? "").trim();
  const pick = { ...DEFAULT_MODELS, ...models };

  if (COMPLEX_PATTERNS.some((re) => re.test(text))) {
    return { tier: "complex", model: pick.complex, reason: "high-complexity design, refactor, or deep debugging" };
  }
  if (text.length >= 450 && CODING_PATTERNS.some((re) => re.test(text))) {
    return { tier: "complex", model: pick.complex, reason: "long multi-part engineering request" };
  }
  if (MECHANICAL_PATTERNS.some((re) => re.test(text)) && text.length < 180) {
    return { tier: "simple", model: pick.simple, reason: "small mechanical edit, UI tweak, or straightforward port" };
  }
  if (CODING_PATTERNS.some((re) => re.test(text))) {
    return { tier: "standard", model: pick.standard, reason: "routine coding, fix, or configuration task" };
  }
  if (SIMPLE_PATTERNS.some((re) => re.test(text)) || text.length <= 28) {
    return { tier: "simple", model: pick.simple, reason: "short lookup, status check, or explanation" };
  }
  return { tier: "standard", model: pick.standard, reason: "general development task" };
}

/** Format the additionalContext line injected by the UserPromptSubmit hook. */
export function routerContext(decision) {
  return (
    `[token-saver model-router] complexity=${decision.tier}, recommended_model=${decision.model} (${decision.reason}). ` +
    `For any \`task\` subagent you launch for this request, explicitly pass model="${decision.model}" unless the user named another model. ` +
    `If this main chat is using a much costlier model for a simple task (or a weaker model for a complex task), add a one-line suggestion to switch to ${decision.model}.`
  );
}
