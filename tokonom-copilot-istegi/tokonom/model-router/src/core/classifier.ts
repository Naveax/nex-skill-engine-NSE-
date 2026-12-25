import type { PrivacyClass, TaskCategory, TaskProfile } from "./types.ts";
import { detectSensitiveContent, mostRestrictive } from "./privacy.ts";
import { clamp } from "./util.ts";

export const ROLE_IDS = [
  "mr-planner",
  "mr-architect",
  "mr-researcher",
  "mr-repo-analyst",
  "mr-developer",
  "mr-debugger",
  "mr-security-reviewer",
  "mr-test-engineer",
  "mr-verifier",
  "mr-alt-solver",
  "mr-integrator",
] as const;
export type RoleId = (typeof ROLE_IDS)[number];

export function isRoleId(value: string | undefined): value is RoleId {
  return !!value && (ROLE_IDS as readonly string[]).includes(value);
}

const KEYWORDS: Array<[TaskCategory, RegExp]> = [
  ["debugging", /\b(bug|debug|stack trace|traceback|exception|failing|failure|fix|broken|crash|root cause|hata|çöz|bozuk)\b/i],
  ["concurrency", /\b(race condition|concurren|async|thread|mutex|deadlock|parallel|atomic|lock-free|yarış|eşzaman)\b/i],
  ["security", /\b(security|vulnerab|auth(?:entication|orization)?|xss|csrf|injection|secret|audit|güvenlik)\b/i],
  ["algorithms", /\b(algorithm|complexity|big-o|dynamic programming|graph|tree|interval|sort|search|optimal|algoritma)\b/i],
  ["math_logic", /\b(proof|theorem|probability|combinator|logic|equation|matematik|mantık|ispat)\b/i],
  ["architecture", /\b(architecture|design|migration|system design|module boundary|scalab|mimari|tasarım)\b/i],
  ["planning", /\b(plan|roadmap|break down|milestone|strategy|planla|yol haritası)\b/i],
  ["refactoring", /\b(refactor|rename|extract|clean ?up|reorganize|modernize|refaktör)\b/i],
  ["testing", /\b(test|pytest|jest|vitest|unittest|coverage|regression|assert|test yaz)\b/i],
  ["cicd", /\b(ci\/cd|pipeline|github actions|workflow|docker|deploy|devops|kubernetes|release)\b/i],
  ["backend", /\b(api|endpoint|server|database|sql|http|rest|graphql|backend|migration)\b/i],
  ["frontend", /\b(css|html|react|vue|svelte|component|ui|frontend|tailwind|dom)\b/i],
  ["repo_analysis", /\b(repo|repository|codebase|where is|find all|explore|structure|symbol|reference|kod taban|proje yapısı)\b/i],
  ["long_context", /\b(entire repo|whole codebase|large file|long context|summarize all|tüm repo|uzun bağlam)\b/i],
  ["memory_management", /\b(memory leak|allocation|garbage collect|use-after-free|buffer overflow|bellek)\b/i],
  ["mcp_tool_calling", /\b(mcp|tool call|function calling|plugin|tool schema)\b/i],
  ["documentation", /\b(readme|docs?|documentation|changelog|comment|dokümantasyon|açıklama)\b/i],
  ["visual", /\b(screenshot|image|diagram|visual|mockup|ui design|görsel|ekran görüntüsü)\b/i],
  ["instruction_following", /\b(follow exactly|exactly as|strict format|only output|talimat)\b/i],
  ["error_recovery", /\b(fallback|retry|recover|resilien|circuit breaker|timeout)\b/i],
];

const LANG_PATTERNS: Array<[TaskCategory, RegExp]> = [
  ["rust", /\b(rust|cargo|\.rs)\b/i],
  ["python", /\b(python|pytest|\.py)\b/i],
  ["cpp", /\b(c\+\+|cpp|cmake|\.hpp|\.cc)\b/i],
  ["csharp", /\b(c#|csharp|\.cs|dotnet|asp\.net)\b/i],
  ["powershell", /\b(powershell|pwsh|\.ps1)\b/i],
  ["typescript", /\b(typescript|\.tsx?|tsc|tsconfig)\b/i],
  ["javascript", /\b(javascript|node\.?js|\.mjs|\.cjs|\.jsx?|npm|package\.json)\b/i],
];

export interface PromptInsights {
  category: TaskCategory;
  categories: TaskCategory[];
  difficulty: 0 | 1 | 2 | 3 | 4;
  requiresVision: boolean;
  sensitive: boolean;
}

export function analyzePrompt(text: string, opts: { attachments?: string[] } = {}): PromptInsights {
  const t = String(text ?? "");
  const lower = t.toLowerCase();
  const scores = new Map<TaskCategory, number>();
  for (const [cat, re] of KEYWORDS) {
    const m = t.match(new RegExp(re.source, "gi"));
    if (m) scores.set(cat, (scores.get(cat) ?? 0) + m.length);
  }
  const langs: TaskCategory[] = [];
  for (const [cat, re] of LANG_PATTERNS) {
    const m = t.match(new RegExp(re.source, "gi"));
    if (m) {
      langs.push(cat);
      scores.set(cat, (scores.get(cat) ?? 0) + Math.min(2, m.length * 0.5));
    }
  }
  const sorted = Array.from(scores.entries()).sort((a, b) => b[1] - a[1]);
  const categories: TaskCategory[] = [];
  for (const [cat] of sorted) categories.push(cat);
  for (const l of langs) if (!categories.includes(l)) categories.push(l);
  const primary: TaskCategory = categories[0] ?? "completion";
  if (!categories.includes("completion")) categories.push("completion");

  let difficulty: PromptInsights["difficulty"] = 2;
  const hardHits = (lower.match(/\b(architecture|concurrency|race condition|deadlock|security|vulnerab|root cause|memory leak|distributed|consensus|migration|refactor across|entire codebase|formal proof|performance bottleneck)\b/g) ?? []).length;
  const trivial = /\b(typo|rename|what is|who is|hello|hi|merhaba|selam|one-liner|single line|küçük)\b/.test(lower);
  if (trivial && t.length < 160) difficulty = 0;
  else if (t.length > 3000 || hardHits >= 3) difficulty = 4;
  else if (t.length > 900 || hardHits >= 1) difficulty = 3;
  else if (t.length < 260 && langs.length <= 1 && primary !== "architecture" && primary !== "concurrency" && primary !== "security" && primary !== "algorithms") difficulty = 1;
  else difficulty = 2;
  if (primary === "algorithms" || primary === "concurrency" || primary === "security" || primary === "architecture") {
    if (hardHits >= 1) difficulty = Math.max(difficulty, 3) as PromptInsights["difficulty"];
  }

  const wantsVision = /\b(screenshot|image|diagram|visual|mockup|photo|pdf|görsel|resim|ekran görüntüsü)\b/i.test(t) || !!(opts.attachments && opts.attachments.some((m) => /image|pdf|video|audio/i.test(m)));
  return { category: primary, categories, difficulty, requiresVision: wantsVision, sensitive: detectSensitiveContent(t) };
}

export function isContinuationPrompt(text: string): boolean {
  const t = String(text ?? "").trim().toLowerCase();
  if (!t) return false;
  return /^(devam( et)?|continue|go on|keep going|proceed|next|ok(ay)? devam|tamam devam|resume)[.! ]*$/i.test(t);
}

export function roleProfile(role: string): { category: TaskCategory; difficulty: 0 | 1 | 2 | 3 | 4; preferDifferentFamily?: boolean } {
  switch (role) {
    case "mr-planner":
      return { category: "planning", difficulty: 2 };
    case "mr-architect":
      return { category: "architecture", difficulty: 3 };
    case "mr-researcher":
      return { category: "repo_analysis", difficulty: 1 };
    case "mr-repo-analyst":
      return { category: "repo_analysis", difficulty: 2 };
    case "mr-developer":
      return { category: "completion", difficulty: 2 };
    case "mr-debugger":
      return { category: "debugging", difficulty: 3 };
    case "mr-security-reviewer":
      return { category: "security", difficulty: 3, preferDifferentFamily: true };
    case "mr-test-engineer":
      return { category: "testing", difficulty: 2 };
    case "mr-verifier":
      return { category: "testing", difficulty: 2, preferDifferentFamily: true };
    case "mr-alt-solver":
      return { category: "completion", difficulty: 2, preferDifferentFamily: true };
    case "mr-integrator":
      return { category: "completion", difficulty: 2 };
    default:
      return { category: "completion", difficulty: 2 };
  }
}

export interface ClassifyOptions {
  projectPrivacy: PrivacyClass;
  sessionPrivacy?: PrivacyClass;
  attachments?: string[];
  contextTokens?: number;
  role?: string;
}

export function buildProfile(text: string, opts: ClassifyOptions): TaskProfile {
  const insight = analyzePrompt(text, { attachments: opts.attachments });
  const role = opts.role && isRoleId(opts.role) ? roleProfile(opts.role) : null;
  const category = role ? role.category : insight.category;
  const categories = Array.from(new Set([category, ...(role ? [] : insight.categories)]));
  let difficulty = role ? (Math.max(role.difficulty, insight.difficulty === 0 ? 1 : Math.min(insight.difficulty, role.difficulty + 1)) as TaskProfile["difficulty"]) : insight.difficulty;
  if (isContinuationPrompt(text)) difficulty = 2;
  let privacy = mostRestrictive(opts.projectPrivacy, opts.sessionPrivacy ?? opts.projectPrivacy);
  if (insight.sensitive) privacy = "sensitive";
  const contextTokens = Math.max(0, opts.contextTokens ?? 0);
  const estimatedOutputTokens = difficulty >= 3 ? 8192 : 4096;
  return {
    category,
    categories,
    difficulty,
    privacy,
    requiresVision: insight.requiresVision,
    contextTokens,
    estimatedInputTokens: Math.max(1000, Math.round(text.length / 4) + 3500),
    estimatedOutputTokens,
    role: opts.role,
    ...(role?.preferDifferentFamily ? { preferDifferentFamily: true } : {}),
  };
}

export function profileFromTaskMeta(meta: { category: TaskCategory; difficulty: number; privacy?: PrivacyClass; requiresVision?: boolean; contextTokens?: number }): TaskProfile {
  return {
    category: meta.category,
    categories: [meta.category, "completion"],
    difficulty: clamp(Math.round(meta.difficulty), 0, 4) as TaskProfile["difficulty"],
    privacy: meta.privacy ?? "synthetic",
    requiresVision: !!meta.requiresVision,
    contextTokens: meta.contextTokens ?? 0,
    estimatedInputTokens: 4000,
    estimatedOutputTokens: meta.difficulty >= 3 ? 8192 : 4096,
  };
}
