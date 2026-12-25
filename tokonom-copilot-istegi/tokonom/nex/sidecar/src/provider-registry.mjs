/**
 * Provider / quota policy registry for NEX MultiChat Local API.
 *
 * This file is sanitized metadata only: no credentials, cookies, tokens or PII. Signal sources are
 * official provider pages where available; exact numeric web quotas are intentionally `null`
 * (UNKNOWN) when the provider does not publish them. Never invent a limit.
 *
 * Verification status vocabulary: PASS | PARTIAL | FAIL | BLOCKED | NOT_MEASURED.
 * Scope: live verification on the active private-desktop account (2026-12-25) + official/public
 * documentation research. Existing 11 active models from 2026-12-24 are preserved.
 */

const CHECKED = '2026-12-25';

const GROUPS = Object.freeze({
  'openai-web': { label: 'OpenAI ChatGPT web account', scope: 'account', account_ref: 'acct:openai-web', sources: ['https://openai.com/chatgpt/pricing/', 'https://help.openai.com/'] },
  'anthropic-web': { label: 'Anthropic Claude web account', scope: 'account', account_ref: 'acct:anthropic-web', sources: ['https://claude.com/pricing', 'https://support.anthropic.com/'] },
  'google-aistudio': { label: 'Google AI Studio web account', scope: 'account', account_ref: 'acct:google-aistudio', sources: ['https://aistudio.google.com/', 'https://ai.google.dev/gemini-api/docs/rate-limits'] },
  'google-gemini-web': { label: 'Google Gemini consumer web account', scope: 'account', account_ref: 'acct:google-gemini-web', sources: ['https://gemini.google.com/', 'https://support.google.com/gemini/'] },
  'xai-web': { label: 'xAI Grok web account', scope: 'account', account_ref: 'acct:xai-web', sources: ['https://x.ai/pricing', 'https://docs.x.ai/'] },
  'qwen-web': { label: 'Qwen Chat web account', scope: 'account', account_ref: 'acct:qwen-web', sources: ['https://chat.qwen.ai/', 'https://qwen.ai/'] },
  'deepseek-web': { label: 'DeepSeek web account', scope: 'account', account_ref: 'acct:deepseek-web', sources: ['https://chat.deepseek.com/', 'https://api-docs.deepseek.com/'] },
  'mistral-web': { label: 'Mistral Le Chat account', scope: 'account', account_ref: 'acct:mistral-web', sources: ['https://mistral.ai/pricing', 'https://help.mistral.ai/'] },
  'perplexity-web': { label: 'Perplexity web account', scope: 'account', account_ref: 'acct:perplexity-web', sources: ['https://www.perplexity.ai/help-center', 'https://www.perplexity.ai/pro'] },
  'duck-web': { label: 'Duck.ai web account', scope: 'account', account_ref: 'acct:duck-web', sources: ['https://duck.ai/', 'https://duckduckgo.com/duckduckgo-help-pages/aichat/'] },
  'poe-web': { label: 'Poe web account', scope: 'account', account_ref: 'acct:poe-web', sources: ['https://poe.com/', 'https://help.poe.com/'] },
  'skywork-web': { label: 'Skywork web account', scope: 'account', account_ref: 'acct:skywork-web', sources: ['https://skywork.ai/', 'https://skywork.ai/pricing'] },
  'genspark-web': { label: 'Genspark web account', scope: 'account', account_ref: 'acct:genspark-web', sources: ['https://www.genspark.ai/', 'https://www.genspark.ai/pricing'] },
  'manus-web': { label: 'Manus web account', scope: 'account', account_ref: 'acct:manus-web', sources: ['https://manus.im/', 'https://manus.im/pricing'] },
  'cohere-web': { label: 'Cohere Playground account', scope: 'account', account_ref: 'acct:cohere-web', sources: ['https://cohere.com/pricing', 'https://docs.cohere.com/docs/rate-limits'] },
  'kimi-web': { label: 'Kimi web account', scope: 'account', account_ref: 'acct:kimi-web', sources: ['https://www.kimi.ai/', 'https://platform.moonshot.ai/docs'] },
  'meta-web': { label: 'Meta AI web account', scope: 'account', account_ref: 'acct:meta-web', sources: ['https://www.meta.ai/', 'https://www.meta.ai/policy'] },
  'arena-web': { label: 'Arena AI web account', scope: 'account', account_ref: 'acct:arena-web', sources: ['https://arena.ai/', 'https://arena.ai/terms'] },
  'you-web': { label: 'You.com account', scope: 'account', account_ref: 'acct:you-web', sources: ['https://you.com/', 'https://you.com/platform/playground/answer'] },
  'glm-web': { label: 'Z.ai / GLM web account', scope: 'account', account_ref: 'acct:glm-web', sources: ['https://chat.z.ai/', 'https://z.ai/pricing', 'https://docs.z.ai/'] },
  'microsoft-copilot-web': { label: 'Microsoft Copilot web account', scope: 'account', account_ref: 'acct:microsoft-copilot-web', sources: ['https://copilot.microsoft.com/', 'https://www.microsoft.com/en-us/microsoft-copilot'] },
  'github-copilot': { label: 'GitHub Copilot developer subscription', scope: 'account', account_ref: 'acct:github-copilot', sources: ['https://github.com/features/copilot', 'https://docs.github.com/en/copilot'] },
});

const UNKNOWN_WEB_WINDOW = Object.freeze({
  kind: 'unknown',
  limit: null,
  used: null,
  remaining: null,
  reset_at: null,
  confidence: 'unknown',
  evidence: 'Provider does not publish an exact numeric quota for this web chat surface; no fixed limit is assumed.',
});

function policy(id, opts) {
  const group = opts.group || `${id}-web`;
  return Object.freeze({
    id,
    model: opts.model || `nex-web/${id}`,
    label: opts.label,
    group,
    plan: opts.plan || 'free-web',
    plan_confidence: opts.plan_confidence || 'documented_or_ui',
    quota_scope: opts.quota_scope || 'provider',
    account_ref: opts.account_ref || GROUPS[group]?.account_ref || `acct:${group}`,
    cost: opts.cost || { subscription_usd_month: 0, api_price_per_million: null, billing: 'web-plan; no per-token billing through NEX Local API' },
    capabilities: {
      tools: opts.tools === undefined ? true : opts.tools,
      vision: opts.vision === true,
      pc_use: opts.pc_use === true,
      structured_outputs: false,
      context_tokens: opts.context_tokens ?? null,
      input: ['text'],
      output: ['text'],
      ...(opts.capabilities || {}),
    },
    windows: opts.windows || { web_quota_unknown: { ...UNKNOWN_WEB_WINDOW } },
    sources: opts.sources || [],
    checked_at: CHECKED,
    verification: opts.verification || 'NOT_MEASURED',
    verification_note: opts.verification_note || '',
    access_status: opts.access_status || 'NOT_MEASURED',
    limitations: opts.limitations || [],
    initialState: opts.initialState || null,
    autoProbe: opts.autoProbe !== false,
  });
}

// Active 11-model family verified in single-chat mode on the private desktop (2026-12-24/25).
// All web chat quotas are UNKNOWN unless the provider publishes a concrete plan window; local
// sidecar admission budgets are added per provider by QuotaManager.
const ACTIVE = [
  policy('chatgpt', {
    label: 'ChatGPT Web',
    group: 'openai-web',
    verification: 'PASS',
    access_status: 'VERIFIED_ACTIVE',
    verification_note: 'Single-chat benchmark 7/7 on 2026-12-24; text, JSON and tool protocol verified. Plan shown as Free in private tab.',
    sources: ['https://openai.com/chatgpt/pricing/', 'https://help.openai.com/'],
    windows: { web_messages_unknown: { ...UNKNOWN_WEB_WINDOW, kind: 'rolling_or_abuse_guardrail', evidence: 'OpenAI describes everyday text chats on Free as unlimited subject to abuse-prevention safeguards; paid plans advertise higher/separate limits. No exact free web counter or reset schedule is published.' } },
    limitations: ['No native token streaming; requested temperature/max_tokens ignored; SSE replay only.', 'Web text chats have abuse-prevention safeguards; do not bulk-create chats.'],
  }),
  policy('qwen', {
    label: 'Qwen Web',
    group: 'qwen-web',
    verification: 'PASS',
    access_status: 'VERIFIED_ACTIVE',
    verification_note: 'Single-chat benchmark 7/7 on 2026-12-24; slower (~11s avg).',
    sources: ['https://chat.qwen.ai/', 'https://qwen.ai/'],
    windows: { web_daily_chats_unknown: { ...UNKNOWN_WEB_WINDOW, kind: 'daily_unknown', evidence: 'Qwen does not publish an exact free daily chat count or reset time; counter is shown in chat UI / Usage page.' } },
  }),
  policy('perplexity', {
    label: 'Perplexity',
    group: 'perplexity-web',
    verification: 'PASS',
    access_status: 'VERIFIED_ACTIVE',
    verification_note: 'Single-chat benchmark 7/7 on 2026-12-24 after prompt-profile workarounds.',
    sources: ['https://www.perplexity.ai/help-center', 'https://www.perplexity.ai/pro'],
    windows: {
      pro_searches_daily: { kind: 'fixed_daily_or_rolling_unknown', limit: 3, used: null, remaining: null, reset_at: null, counts: false, confidence: 'documented_partial', evidence: 'Perplexity Help Center comparison lists 3 Pro Searches/day on Free (third-party snapshots Dec 2026; help-center pages changed during 2026). Exact reset time not published; reference-only allowance, not consumed by basic NEX chat requests.', source: 'documented' },
      research_monthly: { kind: 'monthly', limit: 1, used: null, remaining: null, reset_at: null, counts: false, confidence: 'documented_partial', evidence: 'Free: 1 Research query/month per Help Center comparison; reset timezone not published. Reference-only allowance; NEX basic chat requests do not claim to use Research mode.', source: 'documented' },
    },
    limitations: ['Free plan auto-selects model (Best); advanced model choice may be limited.', 'Web answer includes citations/search; evidence may vary.'],
  }),
  policy('duck', {
    label: 'Duck.ai',
    group: 'duck-web',
    tools: false,
    verification: 'PARTIAL',
    access_status: 'VERIFIED_ACTIVE',
    verification_note: 'Single-chat benchmark 6/7 on 2026-12-24; exact/math/code/json/multi_turn/long_context pass, tool_call unsupported (400 tools_not_supported).',
    sources: ['https://duck.ai/', 'https://duckduckgo.com/duckduckgo-help-pages/duckai', 'https://duckduckgo.com/duckduckgo-help-pages/duckai/usage-limits'],
    windows: { free_daily_unknown: { ...UNKNOWN_WEB_WINDOW, kind: 'daily_unknown', evidence: 'DuckDuckGo states Duck.ai free use has a daily usage limit but does not publish the number; subscribers have separate daily and weekly limits. Reset time not guaranteed.' } },
    limitations: ['No tool calling through NEX bridge (tools:false). Good for calculations, summaries and normal chat.'],
  }),
  policy('cohere', {
    label: 'Cohere Playground',
    group: 'cohere-web',
    verification: 'PASS',
    access_status: 'VERIFIED_ACTIVE',
    verification_note: 'Single-chat benchmark 7/7 on 2026-12-24; fastest active provider (~5s avg).',
    sources: ['https://cohere.com/pricing', 'https://docs.cohere.com/docs/rate-limits'],
    windows: { web_playground_unknown: { ...UNKNOWN_WEB_WINDOW, evidence: 'Cohere Playground account limits not exposed in API/rate-limit docs; trial API key limits (reported 1,000 calls/month, 20 chat req/min) apply to API keys, not this logged-in web playground surface.' } },
  }),
  policy('meta', {
    label: 'Meta AI',
    group: 'meta-web',
    verification: 'PASS',
    access_status: 'VERIFIED_ACTIVE',
    verification_note: 'Single-chat benchmark 7/7 on 2026-12-24; dedicated tool prompt avoids native weather widget.',
    sources: ['https://www.meta.ai/', 'https://ai.meta.com/meta-ai/assistant/', 'https://www.meta.com/help/artificial-intelligence/1831790234178989/'],
    windows: { free_text_unknown: { ...UNKNOWN_WEB_WINDOW, kind: 'daily_or_monthly_unknown', evidence: 'Meta says Meta AI is free for everyday use and is testing daily/monthly limits on more compute-intensive features (media/advanced); no numeric text-chat limit or reset time is published.' } },
  }),
  policy('aistudio-gemini-flash-lite-latest', {
    label: 'AI Studio (gemini-flash-lite-latest)',
    group: 'google-aistudio',
    verification: 'PARTIAL',
    access_status: 'VERIFIED_LIMITED',
    verification_note: 'Single-chat benchmark 7/7 on 2026-12-24; live smoke on 2026-12-25 hit AI Studio rate limit before send. Still registered in the 11-model catalog as limited/non-eligible until a controlled probe succeeds.',
    sources: ['https://aistudio.google.com/', 'https://ai.google.dev/gemini-api/docs/rate-limits', 'https://ai.google.dev/gemini-api/docs/pricing'],
    windows: { aistudio_free_limits_unknown: { ...UNKNOWN_WEB_WINDOW, kind: 'multi_window_rpm_tpm_rpd_unknown', evidence: 'Google publishes no exact free-tier RPM/TPM/RPD numbers for most Gemini web models; limits depend on usage tier and are viewed in AI Studio project page. Docs state RPD resets at midnight Pacific; no numeric limit or guaranteed quota is assumed.' } },
    initialState: { state: 'LIMITED', reason: 'web_rate_limited', evidence: 'AI Studio UI rate limit observed for all five Gemini aliases during live smoke on 2026-12-25; controlled probes only.', observed_at: '2026-12-25T06:06:12Z', confidence: 'high' },
    limitations: ['Free-tier requests may be used to improve Google products; see Google terms.', 'Model quota is account/project-specific and can change; no quota-evasion rotation.', 'Live rate limit observed 2026-12-25; excluded from automatic fallback while ineligible.'],
  }),
  policy('aistudio-gemini-flash-latest', {
    label: 'AI Studio (gemini-flash-latest)', group: 'google-aistudio', verification: 'PARTIAL', access_status: 'VERIFIED_LIMITED',
    verification_note: '7/7 single-chat 2026-12-24; live rate limit observed 2026-12-25. Registered limited/non-eligible until controlled probe succeeds.',
    sources: ['https://aistudio.google.com/', 'https://ai.google.dev/gemini-api/docs/rate-limits'],
    windows: { aistudio_free_limits_unknown: { ...UNKNOWN_WEB_WINDOW, kind: 'multi_window_rpm_tpm_rpd_unknown', evidence: 'No exact free-tier RPM/TPM/RPD numbers published for this alias; check AI Studio project rate-limit page. RPD resets midnight Pacific per docs.' } },
    initialState: { state: 'LIMITED', reason: 'web_rate_limited', evidence: 'AI Studio UI rate limit observed for all five Gemini aliases during live smoke on 2026-12-25; controlled probes only.', observed_at: '2026-12-25T06:06:12Z', confidence: 'high' },
    limitations: ['Live rate limit observed 2026-12-25; excluded from automatic fallback while ineligible.'],
  }),
  policy('aistudio-gemini-3-5-flash-lite', {
    label: 'AI Studio (gemini-3.5-flash-lite)', group: 'google-aistudio', verification: 'PARTIAL', access_status: 'VERIFIED_LIMITED',
    verification_note: '7/7 single-chat 2026-12-24; live rate limit observed 2026-12-25. Registered limited/non-eligible until controlled probe succeeds.',
    sources: ['https://aistudio.google.com/', 'https://ai.google.dev/gemini-api/docs/rate-limits', 'https://ai.google.dev/gemini-api/docs/pricing'],
    windows: { aistudio_free_limits_unknown: { ...UNKNOWN_WEB_WINDOW, kind: 'multi_window_rpm_tpm_rpd_unknown', evidence: 'No exact free-tier RPM/TPM/RPD numbers published for this alias; check AI Studio project rate-limit page. RPD resets midnight Pacific per docs.' } },
    initialState: { state: 'LIMITED', reason: 'web_rate_limited', evidence: 'AI Studio UI rate limit observed for all five Gemini aliases during live smoke on 2026-12-25; controlled probes only.', observed_at: '2026-12-25T06:06:12Z', confidence: 'high' },
    limitations: ['Live rate limit observed 2026-12-25; excluded from automatic fallback while ineligible.'],
    cost: { subscription_usd_month: 0, api_price_per_million: { input: 0.30, output: 2.50, note: 'public paid list price snapshot; not charged by NEX web bridge' }, billing: 'web-plan free tier; API list price separate' },
  }),
  policy('aistudio-gemini-3-8-flash', {
    label: 'AI Studio (gemini-3.8-flash)', group: 'google-aistudio', verification: 'PARTIAL', access_status: 'VERIFIED_LIMITED',
    verification_note: '7/7 single-chat 2026-12-24; live rate limit observed 2026-12-25. Registered limited/non-eligible until controlled probe succeeds.',
    sources: ['https://aistudio.google.com/', 'https://ai.google.dev/gemini-api/docs/rate-limits', 'https://ai.google.dev/gemini-api/docs/pricing'],
    windows: { aistudio_free_limits_unknown: { ...UNKNOWN_WEB_WINDOW, kind: 'multi_window_rpm_tpm_rpd_unknown', evidence: 'No exact free-tier RPM/TPM/RPD numbers published for this alias; check AI Studio project rate-limit page. RPD resets midnight Pacific per docs.' } },
    initialState: { state: 'LIMITED', reason: 'web_rate_limited', evidence: 'AI Studio UI rate limit observed for all five Gemini aliases during live smoke on 2026-12-25; controlled probes only.', observed_at: '2026-12-25T06:06:12Z', confidence: 'high' },
    limitations: ['Live rate limit observed 2026-12-25; excluded from automatic fallback while ineligible.'],
    cost: { subscription_usd_month: 0, api_price_per_million: { input: 0.75, output: 3.75, note: 'promotional public paid price snapshot ending 2026-12-31; not charged by NEX web bridge' }, billing: 'web-plan free tier; API list price separate' },
  }),
  policy('aistudio-gemini-helium', {
    label: 'AI Studio (gemini-helium)', group: 'google-aistudio', verification: 'PARTIAL', access_status: 'VERIFIED_LIMITED',
    verification_note: '7/7 single-chat 2026-12-24 (UI notes output up to 1,048,576 tokens with automatic continuation); live rate limit observed 2026-12-25.',
    sources: ['https://aistudio.google.com/', 'https://ai.google.dev/gemini-api/docs/rate-limits'],
    windows: { aistudio_free_limits_unknown: { ...UNKNOWN_WEB_WINDOW, kind: 'multi_window_rpm_tpm_rpd_unknown', evidence: 'No exact free-tier RPM/TPM/RPD numbers published for this alias; check AI Studio project rate-limit page. RPD resets midnight Pacific per docs.' } },
    initialState: { state: 'LIMITED', reason: 'web_rate_limited', evidence: 'AI Studio UI rate limit observed for all five Gemini aliases during live smoke on 2026-12-25; controlled probes only.', observed_at: '2026-12-25T06:06:12Z', confidence: 'high' },
    limitations: ['Live rate limit observed 2026-12-25; excluded from automatic fallback while ineligible.'],
  }),
];

// AI Studio model-specific profiles that were verified/registered earlier but are currently
// rate-limited. Kept as registered LIMITED profiles (not advertised; Router must not route to them
// automatically until a successful manual/controlled probe).
const LIMITED_AI = [
  policy('aistudio-gemma-4-31b-it', {
    label: 'AI Studio (gemma-4-31b-it)', group: 'google-aistudio', verification: 'FAIL', access_status: 'VERIFIED_LIMITED',
    verification_note: 'Rate-limited during single-chat run; remaining tasks skipped. Earlier exact/math/code passed. Not advertised.',
    tools: null, sources: ['https://aistudio.google.com/', 'https://ai.google.dev/gemini-api/docs/rate-limits'],
    initialState: { state: 'LIMITED', reason: 'web_rate_limited', evidence: 'AI Studio UI: You\'ve reached your rate limit. Please try again later. (observed 2026-12-24; fast-fail verified 2026-12-25)', observed_at: '2026-12-24T19:56:56Z', confidence: 'high' },
    autoProbe: false,
  }),
  policy('aistudio-gemma-4-26b-a4b-it', {
    label: 'AI Studio (gemma-4-26b-a4b-it)', group: 'google-aistudio', verification: 'FAIL', access_status: 'VERIFIED_LIMITED',
    verification_note: 'Rate-limited during single-chat run; remaining tasks skipped. Earlier exact/math/code passed. Not advertised.',
    tools: null, sources: ['https://aistudio.google.com/', 'https://ai.google.dev/gemini-api/docs/rate-limits'],
    initialState: { state: 'LIMITED', reason: 'web_rate_limited', evidence: 'AI Studio UI: You\'ve reached your rate limit. Please try again later. (observed 2026-12-24; fast-fail verified 2026-12-25)', observed_at: '2026-12-24T19:56:56Z', confidence: 'high' },
    autoProbe: false,
  }),
  policy('aistudio-gemini-3-1-flash-lite', {
    label: 'AI Studio (gemini-3.1-flash-lite)', group: 'google-aistudio', verification: 'PASS', access_status: 'VERIFIED_LIMITED',
    verification_note: '7/7 in single-chat run before removal; removed from active catalog by owner decision and kept as registered limited profile.',
    sources: ['https://aistudio.google.com/', 'https://ai.google.dev/gemini-api/docs/rate-limits'],
    initialState: { state: 'LIMITED', reason: 'owner_removed_from_active_catalog', evidence: 'Removed from advertised catalog by user on 2026-12-24; retained as registered non-eligible profile.', observed_at: '2026-12-24T22:57:00Z', confidence: 'high' },
    autoProbe: false,
  }),
  policy('aistudio-gemini-4-hydrogen', {
    label: 'AI Studio (gemini-4-hydrogen)', group: 'google-aistudio', verification: 'FAIL', access_status: 'VERIFIED_LIMITED',
    verification_note: 'Re-tested 2026-12-25: web_rate_limited in 2.5s; helium/ChatGPT healthy. Not advertised.',
    sources: ['https://aistudio.google.com/', 'https://ai.google.dev/gemini-api/docs/rate-limits', 'https://ai.google.dev/gemini-api/docs/pricing'],
    initialState: { state: 'LIMITED', reason: 'web_rate_limited', evidence: 'AI Studio UI: You\'ve reached your rate limit. Please try again later. (observed again 2026-12-25)', observed_at: '2026-12-24T20:32:00Z', confidence: 'high' },
    autoProbe: false,
    cost: { subscription_usd_month: 0, api_price_per_million: { input: 1.50, output: 7.50, note: 'public paid list price snapshot; not charged by NEX web bridge' }, billing: 'web-plan free tier; API list price separate' },
  }),
  policy('aistudio-gemini-robotics-er-2-preview', {
    label: 'AI Studio (gemini-robotics-er-2-preview)', group: 'google-aistudio', verification: 'FAIL', access_status: 'VERIFIED_LIMITED',
    verification_note: 'Run produced no reply; tab closed by owner on 2026-12-24. Registered non-eligible, never auto-activated.',
    tools: null, sources: ['https://aistudio.google.com/', 'https://ai.google.dev/gemini-api/docs/rate-limits'],
    initialState: { state: 'LIMITED', reason: 'no_reply', evidence: 'AI Studio robotics profile produced no reply during live run; closed.', observed_at: '2026-12-24T20:00:00Z', confidence: 'medium' },
    autoProbe: false,
  }),
  policy('aistudio-gemini-decision-1', {
    label: 'AI Studio (gemini-decision-1)', group: 'google-aistudio', verification: 'FAIL', access_status: 'VERIFIED_LIMITED',
    verification_note: 'No chat composer exposed for this AI Studio profile; tab closed by owner. Registered non-eligible.',
    tools: null, sources: ['https://aistudio.google.com/'],
    initialState: { state: 'LIMITED', reason: 'composer_not_available', evidence: 'AI Studio decision profile had no chat composer; not usable as web chat model.', observed_at: '2026-12-24T20:00:00Z', confidence: 'high' },
    autoProbe: false,
  }),
  policy('aistudio-gemini-decision-2', {
    label: 'AI Studio (gemini-decision-2)', group: 'google-aistudio', verification: 'FAIL', access_status: 'VERIFIED_LIMITED',
    verification_note: 'No chat composer exposed for this AI Studio profile; tab closed by owner. Registered non-eligible.',
    tools: null, sources: ['https://aistudio.google.com/'],
    initialState: { state: 'LIMITED', reason: 'composer_not_available', evidence: 'AI Studio decision profile had no chat composer; not usable as web chat model.', observed_at: '2026-12-24T20:00:00Z', confidence: 'high' },
    autoProbe: false,
  }),
];

// Other catalog providers known to the extension/controller but not currently advertised in the
// active private session. Their quota evidence is preserved; documentation-only entries are
// marked NOT_MEASURED/BLOCKED and never auto-activated.
const CATALOG_OTHER = [
  policy('deepseek', {
    label: 'DeepSeek Web', group: 'deepseek-web', verification: 'BLOCKED', access_status: 'POLICY_BLOCKED',
    verification_note: 'Private account suspended on 2026-12-24: "Due to violation of user policies, your account has been suspended until December 31, 2026 21:30." Tab closed; not advertised.',
    sources: ['https://chat.deepseek.com/', 'https://api-docs.deepseek.com/', 'https://api-docs.deepseek.com/quick_start/rate_limit/'],
    windows: { web_daily_quota_unknown: { ...UNKNOWN_WEB_WINDOW, kind: 'daily_unknown', evidence: 'DeepSeek API rate-limit docs cover API keys, not consumer web chat. Free web/app daily quota and 40K-character input reports are not officially published as fixed numbers; status stays UNAVAILABLE while suspended.' } },
    initialState: { state: 'UNAVAILABLE', reason: 'web_account_suspended', evidence: 'DeepSeek UI: Due to violation of user policies, your account has been suspended until December 31, 2026 21:30. (timezone not stated; manual review only)', observed_at: '2026-12-24T19:58:00Z', confidence: 'high' },
    autoProbe: false,
  }),
  policy('gemini', {
    label: 'Gemini Web', group: 'google-gemini-web', verification: 'BLOCKED', access_status: 'NOT_MEASURED',
    verification_note: 'Consumer Gemini tab deferred/closed by owner; AI Studio models cover Google access. Not auto-activated.',
    sources: ['https://gemini.google.com/', 'https://support.google.com/gemini/'],
    windows: { free_tier_unknown: { ...UNKNOWN_WEB_WINDOW, kind: 'rolling_unknown', evidence: 'Consumer Gemini free limits are model/feature-dependent; no exact bridge-relevant quota assumed. AI Studio quota is tracked separately.' } },
  }),
  policy('claude', {
    label: 'Claude Web', group: 'anthropic-web', verification: 'PARTIAL', access_status: 'VERIFIED_PREVIOUS_LIMITED',
    verification_note: '7/7 in prompt-profile benchmark (2026-12-24) before free-message limit; tab closed. Exact plan quota and reset timestamp not published.',
    sources: ['https://claude.com/pricing', 'https://support.anthropic.com/'],
    windows: {
      session_dynamic: { kind: 'dynamic_session_window', window_seconds: null, limit: null, used: null, remaining: null, reset_at: null, confidence: 'documented_partial', evidence: 'Anthropic documentation describes plan-dependent usage sessions (commonly reported as ~5 hours) plus weekly caps with dynamic capacity. Exact counts and reset clocks are account-specific; no fixed reset assumed.' },
      weekly_dynamic: { kind: 'dynamic_weekly_window', window_seconds: null, limit: null, used: null, remaining: null, reset_at: null, confidence: 'documented_partial', evidence: 'Anthropic plan limits include a weekly usage cap; reset assignment not published to the bridge. Exact limit and reset UNKNOWN.' },
    },
    initialState: { state: 'UNKNOWN', reason: 'historical_free_message_limit', evidence: 'Claude UI free-message limit observed 2026-12-24; tab closed; reset time and current remaining quota unknown.', observed_at: '2026-12-24T20:10:00Z', confidence: 'medium' },
    autoProbe: false,
  }),
  policy('grok', {
    label: 'Grok Web', group: 'xai-web', verification: 'BLOCKED', access_status: 'VERIFIED_PREVIOUS_LIMITED',
    verification_note: 'Rate limit reached on 2026-12-24; tab closed. Free limits/reset schedule are not published; do not assume a 24h reset.',
    sources: ['https://x.ai/pricing', 'https://docs.x.ai/'],
    windows: { free_chat_unknown: { ...UNKNOWN_WEB_WINDOW, kind: 'rolling_or_daily_unknown', evidence: 'xAI does not publish exact Free Chat/Voice caps or a fixed reset schedule; free limits are separate from paid weekly usage pools.' } },
    initialState: { state: 'UNKNOWN', reason: 'historical_web_rate_limited', evidence: 'UI: Ücretsiz kullanım sınırına ulaşıldı (observed 2026-12-24); exact reset UNKNOWN.', observed_at: '2026-12-24T17:36:00Z', confidence: 'medium' },
    autoProbe: false,
  }),
  policy('mistral', {
    label: 'Mistral / Le Chat', group: 'mistral-web', verification: 'PARTIAL', access_status: 'VERIFIED_PREVIOUS_LIMITED',
    verification_note: 'Free-message limit observed 2026-12-24 (UI indicated unlock around 19:10 local, later exact test passed); tab closed. Free plan limits not published as fixed numbers.',
    sources: ['https://mistral.ai/pricing', 'https://help.mistral.ai/'],
    windows: { free_messages_unknown: { ...UNKNOWN_WEB_WINDOW, kind: 'daily_or_fair_use_unknown', evidence: 'Mistral publishes limited messages/web searches on Free without exact number; third-party estimates (~25/day) are UNVERIFIED and not used as limits.' } },
  }),
  policy('glm', {
    label: 'GLM / Z.ai Web', group: 'glm-web', verification: 'NOT_MEASURED', access_status: 'NOT_MEASURED',
    verification_note: 'Deferred by owner; not in active family. Official chat is free (guest GLM Flash, signed-in more models) with no published message cap; paid GLM Coding Plan credits are a separate tool-restricted subscription.',
    sources: ['https://chat.z.ai/', 'https://z.ai/pricing', 'https://docs.z.ai/'],
    windows: { free_chat_unknown: { ...UNKNOWN_WEB_WINDOW, kind: 'fair_use_unknown', evidence: 'Z.ai publishes no numeric consumer chat quota or reset schedule as of 2026-12-25. Separate Coding Plan has 5-hour/weekly credits and is restricted to supported coding tools; not assumed here.' } },
  }),
  policy('poe', {
    label: 'Poe', group: 'poe-web', verification: 'PARTIAL', access_status: 'VERIFIED_PREVIOUS_LIMITED',
    verification_note: '7/7 in prompt-profile benchmark before points exhaustion; points modal (current request 197, available 196) on 2026-12-24; tab closed.',
    sources: ['https://poe.com/', 'https://help.poe.com/'],
    windows: { points_balance: { kind: 'points_balance', limit: null, used: null, remaining: null, reset_at: null, confidence: 'documented_partial', evidence: 'Poe uses points; plan points/day and per-request point cost vary by bot/model. Free daily points and reset time are not fixed or published by provider.' } },
    initialState: { state: 'UNKNOWN', reason: 'historical_points_limit', evidence: 'Poe UI points modal showed request cost exceeded available points on 2026-12-24; reset schedule unknown.', observed_at: '2026-12-24T20:05:00Z', confidence: 'high' },
    autoProbe: false,
  }),
  policy('skywork', {
    label: 'Skywork', group: 'skywork-web', verification: 'PARTIAL', access_status: 'VERIFIED_PREVIOUS_LIMITED',
    verification_note: '7/7 earlier; credits exhausted ("Yetersiz kredi") on 2026-12-24; tab closed.',
    sources: ['https://skywork.ai/', 'https://skywork.ai/pricing'],
    windows: { credits: { kind: 'credits', limit: null, used: null, remaining: null, reset_at: null, confidence: 'documented_partial', evidence: 'Skywork UI showed insufficient credits; daily login credits may reset, exact plan quota and reset time not verified.' } },
    initialState: { state: 'UNKNOWN', reason: 'historical_credits_exhausted', evidence: 'Skywork UI: Yetersiz kredi observed 2026-12-24; current credit balance and reset UNKNOWN.', observed_at: '2026-12-24T20:12:00Z', confidence: 'medium' },
    autoProbe: false,
  }),
  policy('genspark', {
    label: 'Genspark', group: 'genspark-web', verification: 'PARTIAL', access_status: 'VERIFIED_PREVIOUS_CLOSED',
    verification_note: '7/7 in prompt-profile benchmark 2026-12-24; tab closed by owner. Not advertised now.',
    sources: ['https://www.genspark.ai/', 'https://www.genspark.ai/pricing'],
  }),
  policy('manus', {
    label: 'Manus', group: 'manus-web', verification: 'PARTIAL', access_status: 'VERIFIED_PREVIOUS_CLOSED',
    verification_note: '6/7 single-chat/prompt-profile tests; long_context exceeds 3000-char composer cap; tab closed.',
    sources: ['https://manus.im/', 'https://manus.im/pricing'],
    limitations: ['Composer hard cap 3000 chars through NEX bridge; long_context returns 413 prompt_too_large.'],
  }),
  policy('aistudio', {
    label: 'Google AI Studio (generic)', group: 'google-aistudio', verification: 'PARTIAL', access_status: 'VERIFIED_PREVIOUS_CLOSED',
    verification_note: 'Generic profile used only when no model-specific AI Studio alias tab is open; aliases preferred and auto-detected. Omitted while aliases active.',
    sources: ['https://aistudio.google.com/', 'https://ai.google.dev/gemini-api/docs/rate-limits'],
    windows: { aistudio_free_limits_unknown: { ...UNKNOWN_WEB_WINDOW, kind: 'multi_window_rpm_tpm_rpd_unknown', evidence: 'No exact free-tier RPM/TPM/RPD numbers published; check AI Studio project rate-limit page. RPD resets midnight Pacific per docs.' } },
  }),
  policy('kimi', {
    label: 'Kimi', group: 'kimi-web', verification: 'PARTIAL', access_status: 'VERIFIED_PREVIOUS_CLOSED',
    verification_note: '7/7 in prompt-profile benchmark 2026-12-24; tab closed by owner. Free chat limits not published numerically.',
    sources: ['https://www.kimi.ai/', 'https://www.kimi.com/membership/pricing/', 'https://www.kimi.com/en/help/others/chat-issues', 'https://platform.moonshot.ai/docs'],
    windows: {
      chat_frequency_unknown: { ...UNKNOWN_WEB_WINDOW, kind: 'frequency_limit_unknown', evidence: 'Kimi Help Center says frequent messages can trigger a conversation/frequency limit and recommends waiting 2-3 hours, but does not publish a numeric count or fixed reset clock.' },
      membership_credits_unknown: { kind: 'credits', limit: null, used: null, remaining: null, reset_at: null, confidence: 'documented_partial', evidence: 'Paid memberships share a monthly credit pool metered by usage; Free plan has limited usage of some models. Exact free chat allowance not published.' },
    },
  }),
  policy('arena', {
    label: 'Arena AI', group: 'arena-web', verification: 'PARTIAL', access_status: 'POLICY_BLOCKED',
    verification_note: '5/6 attempted in single-chat benchmark; tool_call hit reCAPTCHA Security Verification; tab closed by owner; never bypassed.',
    sources: ['https://arena.ai/', 'https://arena.ai/terms'],
    initialState: { state: 'UNAVAILABLE', reason: 'security_verification_required', evidence: 'Arena UI: Security Verification / Protected by reCAPTCHA (observed 2026-12-24); manual verification required.', observed_at: '2026-12-24T19:34:47Z', confidence: 'high' },
    autoProbe: false,
  }),
  policy('you', {
    label: 'You.com Answer', group: 'you-web', verification: 'PARTIAL', access_status: 'VERIFIED_PREVIOUS_CLOSED',
    verification_note: '5/7 single-chat earlier; 400-char composer cap; tab closed by owner.',
    sources: ['https://you.com/', 'https://you.com/platform/playground/answer'],
    tools: false,
    limitations: ['Composer hard cap 400 chars; tool_call and long_context rejected 400/413.'],
  }),
  policy('copilot', {
    label: 'Microsoft Copilot', group: 'microsoft-copilot-web', verification: 'NOT_MEASURED', access_status: 'NOT_MEASURED',
    verification_note: 'Not present in the active private Chrome session or NEX controller allowlist. Official Microsoft pages reviewed 2026-12-25 publish no numeric free Copilot Chat message cap or reset schedule. Requires real authenticated verification before any enablement; not auto-activated.',
    sources: ['https://copilot.microsoft.com/', 'https://www.microsoft.com/en-us/microsoft-copilot'],
    windows: { free_chat_unknown: { ...UNKNOWN_WEB_WINDOW, kind: 'fair_use_unknown', evidence: 'Microsoft describes free Copilot Chat availability but no exact free message count or reset time is published; enterprise Copilot credit limits are separate Microsoft 365 plans.' } },
  }),
  policy('copilot-github', {
    label: 'GitHub Copilot (developer API/IDE)', group: 'github-copilot', verification: 'NOT_MEASURED', access_status: 'NOT_SUPPORTED',
    verification_note: 'Developer IDE/API coding subscription, not a consumer web-chat model surface in this bridge. No login/profile created, no spending or OAuth; not enabled.',
    sources: ['https://github.com/features/copilot', 'https://docs.github.com/en/copilot'],
    tools: false,
    limitations: ['Not a browser chat provider in NEX MultiChat; would require a separately authorized API adapter, out of scope for web-chat bridge.'],
  }),
];

// Remove accidental placeholder entries from the exported catalog.
const ALL_CATALOG_POLICIES = [...ACTIVE, ...LIMITED_AI, ...CATALOG_OTHER].filter(p => !p.hidden);

export const QUOTA_REGISTRY = Object.freeze({
  checked_at: CHECKED,
  groups: GROUPS,
  catalogPolicies: Object.freeze(Object.fromEntries(ALL_CATALOG_POLICIES.map(p => [p.id, p]))),
  // Extra registered-but-not-in-catalog aliases (limited profiles). They are included in quota
  // status as registered/not advertised and never enter the active controller allowlist.
  registeredLimitedProfiles: Object.freeze(Object.fromEntries(LIMITED_AI.map(p => [p.id, p]))),
  activeFamily: Object.freeze([...ACTIVE.map(p => p.id)]),
});

// Shared account/group windows. Exact limits are intentionally unknown unless provider publishes
// them. `counts: true` still tracks observed request counts; limit null means unlimited/unknown
// (never treated as a hard cap).
export const QUOTA_GROUP_WINDOWS = Object.freeze({
  'google-aistudio': Object.freeze({
    shared_account_observed: { kind: 'unknown', limit: null, used: 0, remaining: null, reset_at: null, counts: true, confidence: 'unknown', evidence: 'Google AI Studio free-tier limits are account/project-specific and not published as fixed numbers; usage count is observation only.' },
  }),
  default: Object.freeze({
    shared_account_observed: { kind: 'unknown', limit: null, used: 0, remaining: null, reset_at: null, counts: true, confidence: 'unknown', evidence: 'Shared provider web account window; no numeric shared quota published; usage count is observation only.' },
  }),
});
