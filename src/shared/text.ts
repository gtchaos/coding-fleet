export const text = (s: unknown): s is string => typeof s === 'string' && !!s.trim() && !/[\x00-\x1f\x7f]/.test(s)
