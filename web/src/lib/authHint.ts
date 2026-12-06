export const AUTH_HINT_KEY = 'gcr_auth_hint';
const LOCAL_DEV_USER_KEY = 'gcp_radar_dev_user';

export function markAuthSession(active: boolean): void {
  if (typeof window === 'undefined') return;
  try {
    if (active) {
      window.localStorage.setItem(AUTH_HINT_KEY, '1');
    } else {
      window.localStorage.removeItem(AUTH_HINT_KEY);
    }
  } catch {
    // ignore storage errors
  }
}

export function hasStoredAuthSession(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    const ls = window.localStorage;
    if (!ls) return false;
    if (ls.getItem(AUTH_HINT_KEY) === '1' || Boolean(ls.getItem(LOCAL_DEV_USER_KEY))) {
      return true;
    }
    for (let i = 0; i < ls.length; i++) {
      const key = ls.key(i);
      if (key && key.startsWith('firebase:authUser:')) {
        return true;
      }
    }
  } catch {
    return false;
  }
  return false;
}
