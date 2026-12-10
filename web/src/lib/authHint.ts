export const AUTH_HINT_KEY = 'gcr_auth_hint';
export const AUTH_ACTIVATED_EVENT = 'radar_auth_activated';
const LOCAL_DEV_USER_KEY = 'gcp_radar_dev_user';

function setAuthInStorage(storage: Storage | undefined, active: boolean): void {
  if (!storage) return;
  if (active) {
    storage.setItem(AUTH_HINT_KEY, '1');
  } else {
    storage.removeItem(AUTH_HINT_KEY);
  }
}

function hasAuthInStorage(storage: Storage | undefined): boolean {
  if (!storage) return false;
  if (storage.getItem(AUTH_HINT_KEY) === '1' || Boolean(storage.getItem(LOCAL_DEV_USER_KEY))) {
    return true;
  }
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i);
    if (key && key.startsWith('firebase:authUser:')) {
      return true;
    }
  }
  return false;
}

export function markAuthSession(active: boolean): void {
  if (typeof window === 'undefined') return;
  try {
    setAuthInStorage(window.localStorage, active);
  } catch {
    // ignore localStorage errors
  }
  try {
    setAuthInStorage(window.sessionStorage, active);
  } catch {
    // ignore sessionStorage errors
  }
  if (active) {
    try {
      window.dispatchEvent(new CustomEvent(AUTH_ACTIVATED_EVENT));
    } catch {
      // ignore event errors
    }
  }
}

export function hasStoredAuthSession(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    if (hasAuthInStorage(window.localStorage)) {
      return true;
    }
  } catch {
    // ignore localStorage errors and still check sessionStorage
  }
  try {
    if (hasAuthInStorage(window.sessionStorage)) {
      return true;
    }
  } catch {
    // ignore sessionStorage errors
  }
  return false;
}
