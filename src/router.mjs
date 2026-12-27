// Zero-latency local task-complexity classifier for the UserPromptSubmit hook.
//
// Picks a model tier from the user's prompt so that:
//   - subagents launched via `task` automatically use the tier's model;
//   - the main agent can remind the user when the active main-chat model is overkill or too weak.
//
// Runs locally with no LLM call, so classification itself costs $0 and < 1 ms.

export const SAFE_FALLBACK_MODEL = "gemini-4-neon";

export const DEFAULT_MODELS = {
  simple: "kimi-k3.1-pro",
  standard: "gemini-4-neon",
  complex: "gemini-4-neon",
};

const CLAUDE_MODEL = /claude/i;
const GPT_VERSION = /\bgpt[-_ ]?(\d+)(?:\.(\d+))?/i;
const MODEL_MENTION = /\b(?:claude(?:[-_/][\w.-]+)?|gpt[-_ ]?\d+(?:\.\d+)?(?:[-_][\w.-]+)?)\b/gi;

/** True for Claude models and GPT 6.1+ models, which must never be auto-selected. */
export function isExpensiveModel(model) {
  const name = String(model ?? "").trim();
  if (!name) return false;
  if (CLAUDE_MODEL.test(name)) return true;
  const gpt = GPT_VERSION.exec(name);
  if (!gpt) return false;
  const major = Number(gpt[1]);
  const minor = gpt[2] ? Number(gpt[2]) : 0;
  return major > 6 || (major === 6 && minor >= 1);
}

/** Coarse cost tier for comparing whether the active model exceeds what a task needs. */
export function modelCostRank(model) {
  const name = String(model ?? "").trim().toLowerCase();
  if (!name) return -1;
  if (isExpensiveModel(name)) return 3;
  if (/gemini[-_ ]?4[-_ ]?(neon|carbon)|gemini[-_ ]?3\.1[-_ ]?pro|gemini[-_ ]?2\.5[-_ ]?pro/i.test(name)) return 2;
  if (/luna|flash|lite|mini|nano|haiku/i.test(name)) return 0;
  if (/kimi|deepseek|qwen|gpt[-_ ]?6[-_ ]?sol|gpt[-_ ]?6\.0|gpt[-_ ]?5\.3/i.test(name)) return 1;
  return 1;
}

/** True when `activeModel` is in a higher cost tier than `recommendedModel` for the current task. */
export function isOverkillModel(activeModel, recommendedModel) {
  const active = String(activeModel ?? "").trim();
  if (!active) return false;
  if (isExpensiveModel(active)) return true;
  const activeRank = modelCostRank(active);
  const recRank = modelCostRank(recommendedModel);
  return activeRank >= 0 && recRank >= 0 && activeRank > recRank;
}

/** Extract unique expensive model references mentioned in a prompt. */
export function findExpensiveModelsInText(text) {
  const found = [];
  const seen = new Set();
  for (const match of String(text ?? "").matchAll(MODEL_MENTION)) {
    const token = match[0];
    if (!isExpensiveModel(token)) continue;
    const key = token.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    found.push(token);
  }
  return found;
}

const HIGH_TOKEN_PATTERNS = [
  /会话重建|重建会话|大规模会话|重建上下文|上下文重建|缓存重建|压缩会话|压缩上下文/,
  /大规模|全仓库|全项目|整个仓库|整个项目|整个代码库|批量重构|全面重构|全面审计|全量扫描|扫描所有|遍历所有|多模块|跨模块|迁移整个|迁移方案/,
  /\b(session rebuild|rebuild session|cache rebuild|context rebuild|large[- ]scale|repo(sitory)?[- ]wide|whole repo|entire (repo|project|codebase)|codebase[- ]wide|bulk refactor|mass refactor|full audit|multi[- ]agent)\b/i,
];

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

const QUICK_OPS_PATTERNS = [
  /^(?:部署并)?运行(?:最新版)?到.{0,10}手机|^(?:安卓|android)?运行到.{0,10}手机|^继续(?:完成|生成|执行)?(?:吧|没完成的)?$|^你来重启$|^重启(?:一下)?/i,
];

const EXPLICIT_CONFIRM_SHORT =
  /^(确认|同意|允许|继续|确认继续|同意继续|允许继续|确认使用|同意使用|好的|好吧|没问题|可以|执行吧|继续吧|confirm(ed)?|approve(d)?|agree|yes|proceed|go ahead|ok(ay)?)[!！。.,\s]*$/i;
const EXPLICIT_CONFIRM_PHRASE =
  /(确认|同意|允许|授权).{0,8}(使用|继续|执行|运行|claude|gpt[-_ ]?[67])|\b(confirm|approve|allow)\b.{0,20}\b(claude|gpt[-_ ]?[67]|proceed|continu(e|ing))\b/i;

/** True when the user's message is a standalone confirmation reply (with no separate task body). */
export function isStandaloneConfirmation(prompt) {
  const text = String(prompt ?? "").trim();
  return Boolean(text) && EXPLICIT_CONFIRM_SHORT.test(text);
}

/** True when the user's message explicitly confirms continuing with an expensive model or high-token task. */
export function isExplicitConfirmation(prompt) {
  const text = String(prompt ?? "").trim();
  if (!text) return false;
  return EXPLICIT_CONFIRM_SHORT.test(text) || EXPLICIT_CONFIRM_PHRASE.test(text);
}

/** True when a prompt likely involves a large-scale session rebuild or high token consumption. */
export function isHighTokenTask(prompt) {
  const text = String(prompt ?? "").trim();
  if (HIGH_TOKEN_PATTERNS.some((re) => re.test(text))) return true;
  if (text.length >= 450 && (CODING_PATTERNS.some((re) => re.test(text)) || COMPLEX_PATTERNS.some((re) => re.test(text)))) {
    return true;
  }
  return false;
}

function resolveTier(text) {
  if (COMPLEX_PATTERNS.some((re) => re.test(text))) {
    return { tier: "complex", reason: "high-complexity design, refactor, or deep debugging" };
  }
  if (text.length >= 450 && CODING_PATTERNS.some((re) => re.test(text))) {
    return { tier: "complex", reason: "long multi-part engineering request" };
  }
  if (QUICK_OPS_PATTERNS.some((re) => re.test(text)) && text.length < 40) {
    return { tier: "simple", reason: "routine run, deploy, restart, or continue command" };
  }
  if (MECHANICAL_PATTERNS.some((re) => re.test(text)) && text.length < 180) {
    return { tier: "simple", reason: "small mechanical edit, UI tweak, or straightforward port" };
  }
  if (CODING_PATTERNS.some((re) => re.test(text))) {
    return { tier: "standard", reason: "routine coding, fix, or configuration task" };
  }
  if (SIMPLE_PATTERNS.some((re) => re.test(text)) || text.length <= 28) {
    return { tier: "simple", reason: "short lookup, status check, or explanation" };
  }
  return { tier: "standard", reason: "general development task" };
}

/** Classify a user prompt into a safe model tier and expensive-model confirmation flags. */
export function classifyPrompt(prompt, models = DEFAULT_MODELS, { activeModel } = {}) {
  const text = String(prompt ?? "").trim();
  const pick = { ...DEFAULT_MODELS, ...models };
  const { tier, reason } = resolveTier(text);

  const candidate = pick[tier];
  let model = candidate;
  let blockedConfiguredModel = null;
  if (isExpensiveModel(candidate)) {
    blockedConfiguredModel = candidate;
    model = isExpensiveModel(DEFAULT_MODELS[tier]) ? SAFE_FALLBACK_MODEL : DEFAULT_MODELS[tier];
  }

  const active = typeof activeModel === "string" && activeModel.trim() ? activeModel.trim() : null;
  const expensiveActive = isExpensiveModel(active);
  const overkillActive = !expensiveActive && isOverkillModel(active, model);
  const mentionedExpensiveModels = findExpensiveModelsInText(text);
  const highTokenRisk = isHighTokenTask(text);
  const requiresConfirmation = expensiveActive || overkillActive || mentionedExpensiveModels.length > 0;

  return {
    tier,
    model,
    reason,
    blockedConfiguredModel,
    activeModel: active,
    expensiveActive,
    overkillActive,
    mentionedExpensiveModels,
    highTokenRisk,
    requiresConfirmation,
  };
}

/** Format the additionalContext line injected by the UserPromptSubmit hook. */
export function routerContext(decision, { confirmed = false } = {}) {
  const parts = [
    `[token-saver model-router] complexity=${decision.tier}, recommended_model=${decision.model} (${decision.reason}).`,
    `For any \`task\` subagent you launch for this request, explicitly pass model="${decision.model}" unless the user explicitly confirmed another model.`,
    `Expensive-model policy: NEVER auto-use Claude or GPT-6.1+ models. Any prompt running on or requesting Claude or GPT-6.1+ MUST stop and ask the user for explicit confirmation before proceeding. While on Claude or GPT-6.1+, you MUST also obtain explicit user confirmation before any large-scale session/cache rebuild or high-token-consumption task (e.g. repo-wide scans/refactors, multi-subagent batches, large context rewrites, or session compaction/rebuilds).`,
  ];
  if (decision.blockedConfiguredModel) {
    parts.push(
      `Configured model "${decision.blockedConfiguredModel}" was blocked by the expensive-model policy; fell back to "${decision.model}".`,
    );
  }
  if (confirmed && (decision.expensiveActive || decision.overkillActive)) {
    parts.push(`[CONFIRMED] User explicitly confirmed continuing on "${decision.activeModel}".`);
  } else if (decision.expensiveActive || (decision.mentionedExpensiveModels?.length ?? 0) > 0) {
    const names = [
      ...(decision.expensiveActive && decision.activeModel ? [decision.activeModel] : []),
      ...(decision.mentionedExpensiveModels ?? []),
    ];
    const unique = [...new Set(names)];
    parts.push(
      `[CONFIRMATION REQUIRED] Expensive model detected (${unique.join(", ")}). Even in autopilot mode, STOP immediately and ask ONCE using ask_user (or one concise question followed by task_complete if ask_user is unavailable). NEVER repeat or loop asking for confirmation. Other tool calls are blocked until the user confirms.`,
    );
  } else if (decision.overkillActive) {
    parts.push(
      `[OVERKILL MODEL CONFIRMATION REQUIRED] Active model "${decision.activeModel}" exceeds what this ${decision.tier} task needs (recommended: "${decision.model}"). STOP and ask ONCE using ask_user whether to continue on "${decision.activeModel}" or switch to "${decision.model}".`,
    );
  }
  if (decision.highTokenRisk && !confirmed) {
    parts.push(
      `[HIGH-TOKEN RISK] This prompt involves a large-scale session rebuild or high token consumption. If running on Claude or GPT-6.1+, STOP and obtain explicit user confirmation before starting.`,
    );
  }
  return parts.join(" ");
}
