import type { FirebaseApp } from 'firebase/app';
import type { User, Auth } from 'firebase/auth';
import type { Firestore } from 'firebase/firestore';
import { markAuthSession } from './authHint';

// Public client Firebase configuration for Google Cloud Radar
const firebaseConfig = {
  apiKey: 'AIzaSyB-3ItxZ_RVn5Epqb407jvsOLTGT_dnM6I',
  authDomain: 'gcp-cloud-radar.firebaseapp.com',
  projectId: 'gcp-cloud-radar',
  storageBucket: 'gcp-cloud-radar.firebasestorage.app',
  appId: '1:751333758884:web:de973a9e1464cd58c19331',
};

let appPromise: Promise<FirebaseApp> | null = null;
let authPromise: Promise<Auth> | null = null;
let dbPromise: Promise<Firestore> | null = null;

export function isLocalEnvironment(): boolean {
  if (typeof window === 'undefined') return false;
  return (
    window.location.hostname === 'localhost' ||
    window.location.hostname === '127.0.0.1' ||
    window.location.hostname.endsWith('.local')
  );
}

export async function getFirebaseApp(): Promise<FirebaseApp> {
  if (!appPromise) {
    appPromise = (async () => {
      const { initializeApp, getApps } = await import('firebase/app');
      const apps = getApps();
      return apps.length ? apps[0] : initializeApp(firebaseConfig);
    })();
  }
  return appPromise;
}

export async function getFirebaseAuth(): Promise<Auth> {
  if (!authPromise) {
    authPromise = (async () => {
      const app = await getFirebaseApp();
      const {
        initializeAuth,
        getAuth,
        browserLocalPersistence,
        browserSessionPersistence,
        inMemoryPersistence,
        browserPopupRedirectResolver,
      } = await import('firebase/auth');
      try {
        return initializeAuth(app, {
          persistence: [browserLocalPersistence, browserSessionPersistence, inMemoryPersistence],
          popupRedirectResolver: browserPopupRedirectResolver,
        });
      } catch {
        return getAuth(app);
      }
    })();
  }
  return authPromise;
}

export async function getFirebaseDb(): Promise<Firestore> {
  if (!dbPromise) {
    dbPromise = (async () => {
      const app = await getFirebaseApp();
      const { getFirestore } = await import('firebase/firestore');
      return getFirestore(app, 'radar');
    })();
  }
  return dbPromise;
}

// Local Mock User Storage Key
const LOCAL_DEV_USER_KEY = 'gcp_radar_dev_user';

let lastPostHogUid: string | null = null;

function syncPostHogAuth(user: User | null): void {
  if (typeof window === 'undefined') return;
  let debugLocal = false;
  try {
    debugLocal = window.location.search.includes('posthog_debug=1') || window.localStorage.getItem('posthog_debug') === '1';
  } catch {}
  if (isLocalEnvironment() && !debugLocal) return;
  const ph = (window as any).posthog;
  if (user && user.uid) {
    if (lastPostHogUid !== user.uid) {
      lastPostHogUid = user.uid;
      ph?.identify?.(user.uid, {
        ...(user.email ? { email: user.email } : {}),
        ...(user.displayName ? { name: user.displayName } : {}),
      });
    }
  } else if (lastPostHogUid !== null) {
    lastPostHogUid = null;
    ph?.reset?.();
  }
}

export async function signInWithGoogle(): Promise<User | null> {
  // If in local development, support direct local dev sign-in without hitting prod auth blocks
  if (isLocalEnvironment()) {
    const mockUser: any = {
      uid: 'dev-user-local',
      displayName: 'Canary Sentinel (Borg Unit 42)',
      email: 'borg.sentinel42@googlecloudradar.internal',
      photoURL: 'https://www.gstatic.com/images/branding/product/2x/avatar_square_blue_512dp.png',
    };
    try {
      localStorage.setItem(LOCAL_DEV_USER_KEY, JSON.stringify(mockUser));
      markAuthSession(true);
      window.dispatchEvent(new CustomEvent('radar_auth_change', { detail: mockUser }));
      return mockUser;
    } catch {
      markAuthSession(true);
      return mockUser;
    }
  }

  try {
    const authInstance = await getFirebaseAuth();
    const { GoogleAuthProvider, signInWithPopup } = await import('firebase/auth');
    const googleProvider = new GoogleAuthProvider();
    googleProvider.setCustomParameters({ prompt: 'select_account' });
    const result = await signInWithPopup(authInstance, googleProvider);
    markAuthSession(Boolean(result.user));
    syncPostHogAuth(result.user);
    return result.user;
  } catch (error: any) {
    if (error.code === 'auth/popup-closed-by-user') {
      console.log('Sign-in popup closed by user.');
      return null;
    }
    console.error('Google Sign-In Error:', error.code, error.message);
    throw error;
  }
}

export async function signOutUser(): Promise<void> {
  markAuthSession(false);
  if (isLocalEnvironment()) {
    try {
      localStorage.removeItem(LOCAL_DEV_USER_KEY);
      window.dispatchEvent(new CustomEvent('radar_auth_change', { detail: null }));
    } catch {}
    return;
  }

  const authInstance = await getFirebaseAuth();
  const { signOut } = await import('firebase/auth');
  await signOut(authInstance);
  syncPostHogAuth(null);
}

export function onAuthChange(callback: (user: User | null) => void): () => void {
  if (isLocalEnvironment()) {
    const checkLocalUser = () => {
      try {
        const saved = localStorage.getItem(LOCAL_DEV_USER_KEY);
        callback(saved ? JSON.parse(saved) : null);
      } catch {
        callback(null);
      }
    };

    checkLocalUser();
    const handleAuthEvent = (e: any) => callback(e.detail);
    window.addEventListener('radar_auth_change', handleAuthEvent);
    return () => window.removeEventListener('radar_auth_change', handleAuthEvent);
  }

  let unsubscribe: (() => void) | null = null;
  let active = true;

  getFirebaseAuth().then(async (authInstance) => {
    if (!active) return;
    const { onAuthStateChanged } = await import('firebase/auth');
    if (!active) return;
    unsubscribe = onAuthStateChanged(authInstance, (user) => {
      markAuthSession(Boolean(user));
      syncPostHogAuth(user);
      callback(user);
    });
  }).catch((err) => {
    console.warn('onAuthChange initialization error:', err);
  });

  return () => {
    active = false;
    if (unsubscribe) unsubscribe();
  };
}

export type ReactionType = 'like_change' | 'released' | 'false_positive_or_duplicate';

export interface ReactionState {
  like_change: number;
  released: number;
  false_positive_or_duplicate: number;
  userReactions: Record<ReactionType, boolean>;
}

interface DebounceReactionItem {
  timer: ReturnType<typeof setTimeout>;
  initialValue: boolean;
  targetValue: boolean;
  resolve: (val: boolean) => void;
  reject: (err: any) => void;
}

const reactionDebounceMap = new Map<string, DebounceReactionItem>();

/**
 * Toggle user impact reaction with local fallback, 400ms debouncing, and atomic counter
 */
export async function toggleUserReaction(
  changeId: string,
  user: User | any,
  type: ReactionType,
  currentValue: boolean
): Promise<boolean> {
  const nextValue = !currentValue;
  const storageKey = `gcp_radar_reactions_${changeId}`;

  // 1. Always update local storage reaction map immediately for instant feedback
  try {
    const userVotes = JSON.parse(localStorage.getItem(storageKey) || '{}');
    userVotes[type] = nextValue;
    localStorage.setItem(storageKey, JSON.stringify(userVotes));
  } catch {}

  // 2. If local environment or invalid user, return immediately without calling prod Firestore
  if (isLocalEnvironment() || !user?.uid) {
    return nextValue;
  }

  // 3. Debounce and coalesce rapid clicks into a single Firestore write
  const debounceKey = `${changeId}_${user.uid}_${type}`;

  return new Promise<boolean>((resolve, reject) => {
    const existing = reactionDebounceMap.get(debounceKey);

    if (existing) {
      clearTimeout(existing.timer);
      existing.targetValue = nextValue;
      const prevResolve = existing.resolve;
      existing.resolve = (val: boolean) => {
        prevResolve(val);
        resolve(val);
      };

      existing.timer = setTimeout(async () => {
        reactionDebounceMap.delete(debounceKey);
        await executeReactionSync(changeId, user, type, existing.initialValue, existing.targetValue)
          .then(existing.resolve)
          .catch(existing.reject);
      }, 400);
    } else {
      const item: DebounceReactionItem = {
        timer: null as any,
        initialValue: currentValue,
        targetValue: nextValue,
        resolve,
        reject,
      };

      item.timer = setTimeout(async () => {
        reactionDebounceMap.delete(debounceKey);
        await executeReactionSync(changeId, user, type, item.initialValue, item.targetValue)
          .then(item.resolve)
          .catch(item.reject);
      }, 400);

      reactionDebounceMap.set(debounceKey, item);
    }
  });
}

async function executeReactionSync(
  changeId: string,
  user: User | any,
  type: ReactionType,
  initialValue: boolean,
  targetValue: boolean
): Promise<boolean> {
  // If user toggled on and off rapidly back to initial state, zero writes required!
  if (targetValue === initialValue) {
    return targetValue;
  }

  try {
    const dbInstance = await getFirebaseDb();
    const { doc, writeBatch, serverTimestamp, increment } = await import('firebase/firestore');
    const reactionDocRef = doc(dbInstance, 'changes', changeId, 'reactions', user.uid);
    const changeDocRef = doc(dbInstance, 'changes', changeId);
    const delta = targetValue ? 1 : -1;

    const batch = writeBatch(dbInstance);
    batch.set(
      reactionDocRef,
      {
        user_id: user.uid,
        [type]: targetValue,
        updated_at: serverTimestamp(),
      },
      { merge: true }
    );
    batch.set(
      changeDocRef,
      {
        reaction_counts: {
          [type]: increment(delta),
        },
      },
      { merge: true }
    );
    await batch.commit();

    return targetValue;
  } catch (err) {
    console.warn('Firestore reaction sync fallback (offline/permission):', err);
    return targetValue;
  }
}

/**
 * Listen to live change stats & reaction counts from Firestore (or local state)
 */
export function listenToChange(
  changeId: string,
  callback: (data: { reaction_counts?: Record<string, number>; comments_count?: number } | null) => void
): () => void {
  if (isLocalEnvironment()) {
    const checkLocal = () => {
      try {
        const stored = localStorage.getItem(`gcp_radar_reactions_${changeId}`);
        const userVotes = stored ? JSON.parse(stored) : {};
        callback({
          reaction_counts: {
            like_change: userVotes.like_change ? 1 : 0,
            released: userVotes.released ? 1 : 0,
            false_positive_or_duplicate: userVotes.false_positive_or_duplicate ? 1 : 0,
          },
        });
      } catch {
        callback(null);
      }
    };
    checkLocal();
    const handleUpdate = () => checkLocal();
    window.addEventListener('radar_reaction_update', handleUpdate);
    return () => window.removeEventListener('radar_reaction_update', handleUpdate);
  }

  let unsubscribe: (() => void) | null = null;
  let active = true;

  getFirebaseDb().then(async (dbInstance) => {
    if (!active) return;
    const { doc, onSnapshot } = await import('firebase/firestore');
    if (!active) return;
    const changeDocRef = doc(dbInstance, 'changes', changeId);
    unsubscribe = onSnapshot(
      changeDocRef,
      (docSnap) => {
        if (docSnap.exists()) {
          const data = docSnap.data();
          callback({
            reaction_counts: data.reaction_counts || {},
            comments_count: data.comments_count || 0,
          });
        } else {
          callback(null);
        }
      },
      (err) => {
        console.warn('Change listener fallback:', err);
      }
    );
  }).catch((err) => {
    console.warn('Could not initialize change listener:', err);
  });

  return () => {
    active = false;
    if (unsubscribe) unsubscribe();
  };
}

/**
 * Listen to a specific user's reaction choices on a change
 */
export function listenToUserReactions(
  changeId: string,
  userId: string,
  callback: (reactions: Record<string, boolean>) => void
): () => void {
  const storageKey = `gcp_radar_reactions_${changeId}`;

  if (isLocalEnvironment() || !userId) {
    try {
      const stored = localStorage.getItem(storageKey);
      callback(stored ? JSON.parse(stored) : {});
    } catch {
      callback({});
    }
    return () => {};
  }

  let unsubscribe: (() => void) | null = null;
  let active = true;

  getFirebaseDb().then(async (dbInstance) => {
    if (!active) return;
    const { doc, onSnapshot } = await import('firebase/firestore');
    if (!active) return;
    const reactionDocRef = doc(dbInstance, 'changes', changeId, 'reactions', userId);
    unsubscribe = onSnapshot(
      reactionDocRef,
      (docSnap) => {
        if (docSnap.exists()) {
          const data = docSnap.data();
          const votes: Record<string, boolean> = {
            like_change: Boolean(data.like_change),
            released: Boolean(data.released),
            false_positive_or_duplicate: Boolean(data.false_positive_or_duplicate),
          };
          try {
            localStorage.setItem(storageKey, JSON.stringify(votes));
          } catch {}
          callback(votes);
        } else {
          callback({});
        }
      },
      (err) => {
        console.warn('User reaction listener fallback:', err);
        try {
          const stored = localStorage.getItem(storageKey);
          callback(stored ? JSON.parse(stored) : {});
        } catch {
          callback({});
        }
      }
    );
  }).catch((err) => {
    console.warn('Could not initialize user reaction listener:', err);
  });

  return () => {
    active = false;
    if (unsubscribe) unsubscribe();
  };
}

export interface UserAlertPreferences {
  email: string;
  breakingAlerts: boolean;
  weeklyDigest: boolean;
  allServices: boolean;
  watchedServices: string[];
}

export interface LoadedUserAlertPreferences {
  prefs: UserAlertPreferences;
  exists: boolean;
}

function buildDefaultAlertPreferences(user: User | any): UserAlertPreferences {
  return {
    email: user?.email || '',
    breakingAlerts: true,
    weeklyDigest: true,
    allServices: true,
    watchedServices: [],
  };
}

/**
 * Load user alert preferences along with whether a persisted record already exists.
 * Checks Firestore first in production so state stays fresh across devices/sessions.
 */
export async function loadUserAlertPreferences(user: User | any): Promise<LoadedUserAlertPreferences> {
  const defaultPrefs = buildDefaultAlertPreferences(user);
  if (!user?.uid) {
    return { prefs: defaultPrefs, exists: false };
  }

  const storageKey = `gcp_radar_alert_prefs_${user.uid}`;
  const readCached = (): UserAlertPreferences | null => {
    try {
      const cached = localStorage.getItem(storageKey);
      if (cached) return JSON.parse(cached);
    } catch {}
    return null;
  };

  if (isLocalEnvironment()) {
    const cached = readCached();
    return cached ? { prefs: cached, exists: true } : { prefs: defaultPrefs, exists: false };
  }

  try {
    const dbInstance = await getFirebaseDb();
    const { doc, getDoc } = await import('firebase/firestore');
    const docRef = doc(dbInstance, 'users', user.uid);
    const snap = await getDoc(docRef);
    if (snap.exists()) {
      const data = snap.data();
      const prefs: UserAlertPreferences = {
        email: data.email || user.email || '',
        breakingAlerts: data.breakingAlerts !== undefined ? data.breakingAlerts : true,
        weeklyDigest: data.weeklyDigest !== undefined ? data.weeklyDigest : true,
        allServices: data.allServices !== undefined ? data.allServices : true,
        watchedServices: Array.isArray(data.watchedServices) ? data.watchedServices : [],
      };
      try {
        localStorage.setItem(storageKey, JSON.stringify(prefs));
      } catch {}
      return { prefs, exists: true };
    }

    try {
      localStorage.removeItem(storageKey);
    } catch {}
    return { prefs: defaultPrefs, exists: false };
  } catch (err) {
    console.warn('Failed to fetch user alert preferences:', err);
    const cached = readCached();
    if (cached) {
      return { prefs: cached, exists: true };
    }
    return { prefs: defaultPrefs, exists: false };
  }
}

/**
 * Get user alert preferences from Firestore with local storage fallback
 */
export async function getUserAlertPreferences(user: User | any): Promise<UserAlertPreferences> {
  const { prefs } = await loadUserAlertPreferences(user);
  return prefs;
}

/**
 * Save user alert preferences to Firestore with local cache
 */
export async function saveUserAlertPreferences(
  user: User | any,
  prefs: Partial<UserAlertPreferences>
): Promise<UserAlertPreferences> {
  const defaultPrefs = buildDefaultAlertPreferences(user);
  const storageKey = user?.uid ? `gcp_radar_alert_prefs_${user.uid}` : '';
  let existingPrefs: Partial<UserAlertPreferences> = {};
  if (storageKey) {
    try {
      const cached = localStorage.getItem(storageKey);
      if (cached) existingPrefs = JSON.parse(cached);
    } catch {}
  }

  const fullPrefs: UserAlertPreferences = {
    email: prefs.email ?? existingPrefs.email ?? defaultPrefs.email,
    breakingAlerts: prefs.breakingAlerts ?? existingPrefs.breakingAlerts ?? defaultPrefs.breakingAlerts,
    weeklyDigest: prefs.weeklyDigest ?? existingPrefs.weeklyDigest ?? defaultPrefs.weeklyDigest,
    allServices: prefs.allServices ?? existingPrefs.allServices ?? defaultPrefs.allServices,
    watchedServices: prefs.watchedServices ?? existingPrefs.watchedServices ?? defaultPrefs.watchedServices,
  };

  if (!user?.uid) return fullPrefs;

  if (!isLocalEnvironment()) {
    const dbInstance = await getFirebaseDb();
    const { doc, setDoc, serverTimestamp } = await import('firebase/firestore');
    const docRef = doc(dbInstance, 'users', user.uid);
    const firestorePatch: Record<string, any> = {
      uid: user.uid,
      email: (user.email || '').slice(0, 120),
      displayName: (user.displayName || '').slice(0, 100),
      photoURL: (user.photoURL || '').slice(0, 500),
      updated_at: serverTimestamp(),
    };
    if (prefs.breakingAlerts !== undefined) firestorePatch.breakingAlerts = prefs.breakingAlerts;
    if (prefs.weeklyDigest !== undefined) firestorePatch.weeklyDigest = prefs.weeklyDigest;
    if (prefs.allServices !== undefined) firestorePatch.allServices = prefs.allServices;
    if (prefs.watchedServices !== undefined) {
      firestorePatch.watchedServices = prefs.watchedServices.slice(0, 100);
    }

    await setDoc(docRef, firestorePatch, { merge: true });
  }

  try {
    localStorage.setItem(storageKey, JSON.stringify(fullPrefs));
    window.dispatchEvent(new CustomEvent('radar_alert_prefs_update', { detail: fullPrefs }));
  } catch {}

  return fullPrefs;
}
