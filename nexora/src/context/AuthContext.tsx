import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';
import { onAuthStateChanged, type User as FirebaseUser } from 'firebase/auth';
import {
  collection,
  doc,
  getDoc,
  getDocs,
  limit,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
} from 'firebase/firestore';
import {
  auth,
  authPersistenceReady,
  consumePendingGoogleIntent,
  db,
  fetchGoogleRedirectResult,
  formatFirebaseAuthError,
  handleFirestoreError,
  isSafeUrl,
  logOut,
  OperationType,
  testConnection,
} from '../lib/firebase.ts';
import { registerCurrentSession, syncUserAuthEmail } from '../services/firestoreService.ts';
import { useI18n } from './I18nContext.tsx';
import { useTheme } from './ThemeContext.tsx';
import type {
  CompanyProfile,
  NotificationItem,
  StudentProfile,
  SupportedLang,
  UserRecord,
  UserRole,
} from '../types/models.ts';

const BOOTSTRAP_ADMIN_EMAIL = 'littlemoonie880@gmail.com';

interface EnsureUserParams {
  user: FirebaseUser;
  role: 'student' | 'company';
  displayName: string;
  lang?: SupportedLang;
  studentDefaults?: Partial<StudentProfile>;
  companyDefaults?: Partial<CompanyProfile>;
}

interface AuthContextValue {
  authReady: boolean;
  firebaseUser: FirebaseUser | null;
  userRecord: UserRecord | null;
  studentProfile: StudentProfile | null;
  companyProfile: CompanyProfile | null;
  isAdmin: boolean;
  isEmailVerified: boolean;
  unreadCount: number;
  redirectAuthError: string | null;
  clearRedirectAuthError: () => void;
  refreshUserState: () => Promise<void>;
  ensureUserAccount: (params: EnsureUserParams) => Promise<UserRecord>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

async function upsertUserDocuments({
  user,
  role,
  displayName,
  lang = 'en',
  studentDefaults,
  companyDefaults,
}: EnsureUserParams): Promise<UserRecord> {
  const userRef = doc(db, 'users', user.uid);
  const existingSnap = await getDoc(userRef);
  const isBootstrap = user.emailVerified && user.email === BOOTSTRAP_ADMIN_EMAIL;
  const assignedRole: UserRole = isBootstrap ? 'admin' : role;
  const safeGoogleAvatar =
    user.photoURL && isSafeUrl(user.photoURL)
      ? user.photoURL.trim().slice(0, 120000)
      : '';

  if (!existingSnap.exists()) {
    const now = serverTimestamp();
    const cleanName =
      displayName.trim().slice(0, 120) ||
      user.displayName?.trim().slice(0, 120) ||
      user.email?.split('@')[0]?.slice(0, 120) ||
      'NEXORA Member';

    const newUser: UserRecord = {
      uid: user.uid,
      email: (user.email || `${user.uid}@nexora.local`).trim().slice(0, 200),
      displayName: cleanName,
      role: assignedRole,
      status: 'active',
      preferredLang: lang,
      emailNotifications: true,
      profileVisible: true,
      ...(safeGoogleAvatar ? { avatarUrl: safeGoogleAvatar } : {}),
      createdAt: now,
      updatedAt: now,
    };

    try {
      await setDoc(userRef, newUser);
    } catch (error) {
      handleFirestoreError(error, OperationType.CREATE, `users/${user.uid}`);
    }

    if (user.emailVerified) {
      if (assignedRole === 'student') {
        try {
          await setDoc(doc(db, 'studentProfiles', user.uid), {
            uid: user.uid,
            fullName: cleanName || 'Student Member',
            headline: studentDefaults?.headline || 'Computer Science & Product Engineering Student',
            university: studentDefaults?.university || 'International University',
            academicField: studentDefaults?.academicField || 'Computer Science',
            graduationYear: studentDefaults?.graduationYear || 2027,
            location: studentDefaults?.location || 'Paris, France',
            bio:
              studentDefaults?.bio ||
              'Ambitious university student exploring internships, technical collaborations, and real-world product challenges.',
            mainSkill: studentDefaults?.mainSkill || 'Full-Stack Development',
            skillCategory: studentDefaults?.skillCategory || 'Software Engineering',
            experienceLevel: studentDefaults?.experienceLevel || 'Intermediate',
            hourlyRate: studentDefaults?.hourlyRate ?? 35,
            availability: studentDefaults?.availability || 'Internship',
            portfolioUrl: studentDefaults?.portfolioUrl || '',
            cvFileName: studentDefaults?.cvFileName || '',
            avatarHue: 'purple',
            isPublic: true,
            createdAt: now,
            updatedAt: now,
          });
        } catch (error) {
          handleFirestoreError(error, OperationType.CREATE, `studentProfiles/${user.uid}`);
        }
      } else if (assignedRole === 'company') {
        const cName = companyDefaults?.companyName?.trim() || cleanName || 'Partner Company';
        const logoCode =
          cName
            .split(/\s+/)
            .map((w) => w[0])
            .join('')
            .toUpperCase()
            .slice(0, 3) || 'NX';
        try {
          await setDoc(doc(db, 'companyProfiles', user.uid), {
            uid: user.uid,
            companyName: cName.slice(0, 140),
            industry: companyDefaults?.industry || 'Technology & AI',
            location: companyDefaults?.location || 'London, UK',
            website: companyDefaults?.website || '',
            companySize: companyDefaults?.companySize || '11-50 employees',
            description:
              companyDefaults?.description ||
              'Forward-thinking technology company collaborating with emerging university talent on internships and real product initiatives.',
            logoCode,
            verified: false,
            createdAt: now,
            updatedAt: now,
          });
        } catch (error) {
          handleFirestoreError(error, OperationType.CREATE, `companyProfiles/${user.uid}`);
        }
      }
    }

    return newUser;
  }

  // Existing account: sync missing or refreshed Google identity fields without duplicating
  const existing = existingSnap.data() as UserRecord;
  const syncPatch: Record<string, unknown> = {};

  if (user.email && user.emailVerified && existing.email !== user.email) {
    syncPatch.email = user.email.trim().slice(0, 200);
  }
  if (
    user.displayName &&
    (!existing.displayName ||
      existing.displayName === 'NEXORA Member' ||
      existing.displayName === 'Student Member')
  ) {
    syncPatch.displayName = user.displayName.trim().slice(0, 120);
  }
  if (safeGoogleAvatar && !existing.avatarUrl) {
    syncPatch.avatarUrl = safeGoogleAvatar;
  }

  if (Object.keys(syncPatch).length > 0) {
    syncPatch.updatedAt = serverTimestamp();
    try {
      await updateDoc(userRef, syncPatch);
      return { ...existing, ...syncPatch } as UserRecord;
    } catch {
      // Return existing record gracefully if deferred sync cannot complete
    }
  }

  return existing;
}

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const { setLang } = useI18n();
  const { applyAppearance } = useTheme();
  const [authReady, setAuthReady] = useState(false);
  const [firebaseUser, setFirebaseUser] = useState<FirebaseUser | null>(null);
  const [userRecord, setUserRecord] = useState<UserRecord | null>(null);
  const [studentProfile, setStudentProfile] = useState<StudentProfile | null>(null);
  const [companyProfile, setCompanyProfile] = useState<CompanyProfile | null>(null);
  const [isAdmin, setIsAdmin] = useState(false);
  const [unreadCount, setUnreadCount] = useState(0);
  const [redirectAuthError, setRedirectAuthError] = useState<string | null>(null);

  const clearRedirectAuthError = useCallback(() => setRedirectAuthError(null), []);

  const loadUserDetails = useCallback(
    async (user: FirebaseUser | null) => {
      if (!user) {
        setUserRecord(null);
        setStudentProfile(null);
        setCompanyProfile(null);
        setIsAdmin(false);
        setUnreadCount(0);
        return;
      }

      let adminFlag = user.emailVerified && user.email === BOOTSTRAP_ADMIN_EMAIL;
      try {
        const adminSnap = await getDoc(doc(db, 'admins', user.uid));
        if (adminSnap.exists() && user.emailVerified) {
          adminFlag = true;
        }
      } catch {
        // Non-admin users may not have an admin doc; ignore
      }

      let uRecord: UserRecord | null = null;
      try {
        const userSnap = await getDoc(doc(db, 'users', user.uid));
        if (userSnap.exists()) {
          uRecord = userSnap.data() as UserRecord;
          if (uRecord.role === 'admin' && user.emailVerified) {
            adminFlag = true;
          }
          if (user.email && uRecord.email !== user.email && user.emailVerified) {
            void syncUserAuthEmail(user.uid, user.email);
            uRecord = { ...uRecord, email: user.email };
          }
        } else if (adminFlag) {
          const now = serverTimestamp();
          const safeAvatar =
            user.photoURL && isSafeUrl(user.photoURL)
              ? user.photoURL.trim().slice(0, 120000)
              : '';
          const bootstrapUser: UserRecord = {
            uid: user.uid,
            email: user.email || BOOTSTRAP_ADMIN_EMAIL,
            displayName: user.displayName || 'NEXORA Admin',
            role: 'admin',
            status: 'active',
            preferredLang: 'en',
            emailNotifications: true,
            profileVisible: true,
            ...(safeAvatar ? { avatarUrl: safeAvatar } : {}),
            createdAt: now,
            updatedAt: now,
          };
          await setDoc(doc(db, 'users', user.uid), bootstrapUser);
          uRecord = bootstrapUser;
        }
      } catch (error) {
        handleFirestoreError(error, OperationType.GET, `users/${user.uid}`);
      }

      if (uRecord) {
        const serverEpoch = uRecord.sessionEpoch ?? 1;
        if (typeof window !== 'undefined') {
          const epochKey = `nexora_epoch_${user.uid}`;
          const localEpochRaw = window.localStorage.getItem(epochKey);
          if (localEpochRaw && Number(localEpochRaw) < serverEpoch) {
            window.localStorage.removeItem(epochKey);
            await logOut();
            setUserRecord(null);
            setStudentProfile(null);
            setCompanyProfile(null);
            setIsAdmin(false);
            setUnreadCount(0);
            return;
          }
          window.localStorage.setItem(epochKey, String(serverEpoch));
        }
        void registerCurrentSession(user.uid, serverEpoch);
        if (uRecord.preferredLang) {
          setLang(uRecord.preferredLang);
        }
        applyAppearance({
          themeMode: uRecord.themeMode,
          accentTheme: uRecord.accentTheme,
          compactMode: uRecord.compactMode,
          reducedMotion: uRecord.reducedMotion,
        });
      }

      setIsAdmin(adminFlag);
      setUserRecord(uRecord);

      if (uRecord?.role === 'student') {
        try {
          const sSnap = await getDoc(doc(db, 'studentProfiles', user.uid));
          setStudentProfile(
            sSnap.exists() ? ({ id: sSnap.id, ...sSnap.data() } as StudentProfile) : null,
          );
        } catch (error) {
          handleFirestoreError(error, OperationType.GET, `studentProfiles/${user.uid}`);
        }
        setCompanyProfile(null);
      } else if (uRecord?.role === 'company') {
        try {
          const cSnap = await getDoc(doc(db, 'companyProfiles', user.uid));
          setCompanyProfile(
            cSnap.exists() ? ({ id: cSnap.id, ...cSnap.data() } as CompanyProfile) : null,
          );
        } catch (error) {
          handleFirestoreError(error, OperationType.GET, `companyProfiles/${user.uid}`);
        }
        setStudentProfile(null);
      } else {
        setStudentProfile(null);
        setCompanyProfile(null);
      }

      try {
        const nSnap = await getDocs(
          query(
            collection(db, 'notifications'),
            where('userId', '==', user.uid),
            where('read', '==', false),
            limit(50),
          ),
        );
        setUnreadCount((nSnap.docs as unknown as { data: () => NotificationItem }[]).length);
      } catch {
        setUnreadCount(0);
      }
    },
    [applyAppearance, setLang],
  );

  useEffect(() => {
    let active = true;
    void testConnection();

    // Ensure persistence is settled and consume any pending OAuth redirect sign-in once on startup
    const redirectInitPromise = authPersistenceReady
      .then(() => fetchGoogleRedirectResult())
      .then(async (result) => {
        if (result?.user) {
          const intent = consumePendingGoogleIntent();
          await upsertUserDocuments({
            user: result.user,
            role: intent?.role || 'student',
            displayName:
              intent?.displayName ||
              result.user.displayName ||
              result.user.email?.split('@')[0] ||
              'NEXORA Member',
            lang: intent?.lang || 'en',
            studentDefaults: intent?.studentDefaults,
            companyDefaults: intent?.companyDefaults,
          });
        }
      })
      .catch((err) => {
        if (active) {
          setRedirectAuthError(formatFirebaseAuthError(err));
        }
      });

    const unsub = onAuthStateChanged(auth, async (user) => {
      await redirectInitPromise;
      if (!active) return;
      setFirebaseUser(user);
      await loadUserDetails(user);
      if (active) {
        setAuthReady(true);
      }
    });

    return () => {
      active = false;
      unsub();
    };
  }, [loadUserDetails]);

  const refreshUserState = useCallback(async () => {
    if (auth.currentUser) {
      await auth.currentUser.reload();
      setFirebaseUser(auth.currentUser);
      await loadUserDetails(auth.currentUser);
    } else {
      await loadUserDetails(null);
    }
  }, [loadUserDetails]);

  const ensureUserAccount = useCallback(
    async (params: EnsureUserParams): Promise<UserRecord> => {
      const record = await upsertUserDocuments(params);
      await loadUserDetails(params.user);
      return record;
    },
    [loadUserDetails],
  );

  return (
    <AuthContext.Provider
      value={{
        authReady,
        firebaseUser,
        userRecord,
        studentProfile,
        companyProfile,
        isAdmin,
        isEmailVerified: Boolean(firebaseUser?.emailVerified),
        unreadCount,
        redirectAuthError,
        clearRedirectAuthError,
        refreshUserState,
        ensureUserAccount,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used within AuthProvider');
  return ctx;
}
