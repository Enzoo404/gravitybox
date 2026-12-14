import type { ThinkingEffortLevel } from '../model-identity.js';

export type InsightCardId =
  | 'quota_value'
  | 'compute_value'
  | 'model_mix'
  | 'cache_hit'
  | 'coding_rhythm'
  | 'token_velocity'
  | 'session_depth'
  | 'dev_profile';

export const INSIGHT_CARD_ORDER: InsightCardId[] = [
  'quota_value',
  'compute_value',
  'model_mix',
  'cache_hit',
  'coding_rhythm',
  'token_velocity',
  'session_depth',
  'dev_profile',
];

export const QUOTA_VALUE_MIN_USED_PCT = 10;
export const QUOTA_VALUE_ROUGH_MAX_USED_PCT = 20;
export const CACHE_HIT_TARGET_PCT = 75;
export const CACHE_MODEL_MIN_REQUESTS = 5;
export const CACHE_BUCKET_MIN_REQUESTS = 3;
export const CACHE_TTL_GAP_SECONDS = 300;
export const MIN_VELOCITY_MODEL_SAMPLES = 3;
export const MAX_VALID_TTFT_SECONDS = 600;
export const DEV_PROFILE_MIN_REQUESTS = 15;
export const DEV_PROFILE_MIN_ACTIVE_DAYS = 3;
export const MODEL_MIX_TREND_SERIES_LIMIT = 4;

export const DEEP_THINKING_EFFORTS = new Set<ThinkingEffortLevel>(['high', 'xhigh', 'max']);
export const MEDIUM_THINKING_EFFORTS = new Set<ThinkingEffortLevel>(['medium', 'thinking']);
export const LIGHT_THINKING_EFFORTS = new Set<ThinkingEffortLevel>(['minimal', 'extra_low', 'low']);
export const LATE_NIGHT_HOURS = new Set<number>([23, 0, 1, 2, 3, 4]);
export const EARLY_BIRD_HOURS = new Set<number>([5, 6, 7]);

export const GENERIC_GEMINI_TIER_TOKENS = new Set([
  'pro', 'flash', 'ultra', 'nano', 'lite', 'default', 'exp', 'preview', 'trial',
  'high', 'low', 'medium', 'minimal', 'max', 'thinking',
]);

export const MAX_STORED_EVENTS_PER_SESSION = 8192;
export const MAX_TOTAL_STORED_SESSION_EVENTS = 100_000;
export const MAX_TOTAL_STORED_SESSION_EVENTS_SOFT_CAP = MAX_TOTAL_STORED_SESSION_EVENTS + 65_536;
