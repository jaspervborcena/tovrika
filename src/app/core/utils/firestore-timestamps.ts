// Use concrete Date objects for timestamps so clients see immediate values

/**
 * Apply timestamps for newly created documents.
 * Uses concrete Dates online and ISO strings offline; explicit timestamps are preserved.
 */
export function applyCreateTimestamps<T extends Record<string, any>>(data: T, online = true): T {
  const out = { ...(data || {}) } as T;
  if (online) {
    const ca = (out as any)['createdAt'];
    const ua = (out as any)['updatedAt'];
    const hasUpdatedAt = ua !== undefined && ua !== null;
    if (ca === undefined) {
      const now = new Date();
      (out as any)['createdAt'] = now as any;
      if (!hasUpdatedAt) (out as any)['updatedAt'] = now as any;
    } else if (!hasUpdatedAt) {
      (out as any)['updatedAt'] =
        ca instanceof Date || typeof ca === 'string' || typeof ca === 'number'
          ? ca
          : new Date() as any;
    }
  } else {
    const now = new Date().toISOString();
    if ((out as any)['createdAt'] === undefined) (out as any)['createdAt'] = now as any;
    if ((out as any)['updatedAt'] === undefined || (out as any)['updatedAt'] === null) {
      (out as any)['updatedAt'] = now as any;
    }
  }
  return out;
}

/**
 * Apply updatedAt timestamp for updates.
 */
export function applyUpdateTimestamp<T extends Record<string, any>>(updates: T, online = true): T {
  const out = { ...(updates || {}) } as T;
  if (online) {
    (out as any)['updatedAt'] = new Date() as any;
  } else {
    (out as any)['updatedAt'] = new Date().toISOString() as any;
  }
  return out;
}
