import React, { useEffect, useMemo, useRef, useState } from 'react';
import L from 'leaflet';
import confetti from 'canvas-confetti';
import { onAuthStateChanged, User } from 'firebase/auth';
import {
  auth,
  completeGoogleRedirectSignIn,
  isRunningInIframe,
  signInWithGoogle,
  signOutUser,
} from './firebase';
import {
  createLivePlanRoom,
  finishLivePlan,
  generateSafePlanId,
  hasArrived,
  isAtPoint,
  joinOrUpdateGuestInRoom,
  LiveParticipantDoc,
  LivePlanDoc,
  sendQuickPulse,
  subscribeToParticipants,
  subscribeToPlan,
  syncMyTelemetry,
} from './services/liveRooms';
import { downloadPostcardAsImage, sharePostcardAsFile } from './utils/postcardCanvas';
import {
  calculateHaversineDistanceMeters,
  formatDistanceETA,
  GEOFENCE_RADIUS_METERS,
  DEFAULT_MEETING_POINT,
} from './utils/geofencing';
import {
  getRecentPlaces,
  PlaceSearchResult,
  reverseGeocode,
  saveRecentPlace,
  searchPlaces,
} from './utils/geocoding';
import {
  ALLY_VENUES,
  AllyVenue,
  getAllyVenueById,
  getAllyVenueCoords,
} from './data/allyVenues';
import welcomeSocialMeetupImg from './assets/images/welcome_social_meetup_1796224128412.jpg';

type WhenOption = 'now' | '30m' | 'custom';
type LocationMode = 'free' | 'ally';
type ThemeMode = 'dark' | 'light';

interface PlanData {
  title: string;
  vibe: string;
  when?: string;
  mode?: LocationMode;
  allyId?: string;
  lat?: number;
  lng?: number;
}

function buildShortRoomUrl(planId: string): string {
  const origin =
    typeof window !== 'undefined' && window.location.origin
      ? window.location.origin
      : 'https://planealo-aqui.netlify.app';
  return `${origin}/?id=${encodeURIComponent(planId)}`;
}

function formatClock12h(date: Date): string {
  const hours24 = date.getHours();
  const minutes = String(date.getMinutes()).padStart(2, '0');
  const period = hours24 >= 12 ? 'PM' : 'AM';
  const hours12 = hours24 % 12 || 12;
  return `${hours12}:${minutes} ${period}`;
}

function computeExactPlanTimeLabel(
  whenOption: WhenOption,
  customTime: string,
  now: Date = new Date()
): string {
  if (whenOption === 'now') {
    return formatClock12h(now);
  }
  if (whenOption === '30m') {
    return formatClock12h(new Date(now.getTime() + 30 * 60 * 1000));
  }
  const match = /^(\d{1,2}):(\d{2})$/.exec((customTime || '').trim());
  if (match) {
    const targetDate = new Date(now);
    targetDate.setHours(Number(match[1]), Number(match[2]), 0, 0);
    return formatClock12h(targetDate);
  }
  return formatClock12h(now);
}

const VIBE_OPTIONS = [
  { name: 'Chill', emoji: '☕' },
  { name: 'Rumba', emoji: '🎉' },
  { name: 'Comida', emoji: '🍔' },
  { name: 'Deporte', emoji: '⚽' },
];

const AVATAR_OPTIONS = ['⚡', '🚀', '🔥', '☕', '👟', '🏃', '😎', '🎯'];

const PULSE_OPTIONS = [
  'Ya salí 👟',
  '5 min tarde ⏱️',
  'Ya pedí mesa ☕',
  '¡Llegué! 🎯',
];

function escapeHtml(value: string): string {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function getStoredString(key: string, fallback: string): string {
  if (typeof window === 'undefined') return fallback;
  try {
    return localStorage.getItem(key) || fallback;
  } catch {
    return fallback;
  }
}

function hasValidParticipantCoords(p: LiveParticipantDoc): boolean {
  return (
    p.lat !== null &&
    p.lng !== null &&
    typeof p.lat === 'number' &&
    Number.isFinite(p.lat) &&
    p.lat >= -90 &&
    p.lat <= 90 &&
    typeof p.lng === 'number' &&
    Number.isFinite(p.lng) &&
    p.lng >= -180 &&
    p.lng <= 180
  );
}

function isParticipantArrivedInTarget(
  p: LiveParticipantDoc,
  target: [number, number]
): boolean {
  return isAtPoint(p, target) && hasArrived(p, target);
}

export default function App() {
  // ========================================
  // AUTENTICACIÓN & IDENTIDAD DEL USUARIO
  // ========================================
  const [authUser, setAuthUser] = useState<User | null>(null);
  const [authReady, setAuthReady] = useState<boolean>(false);
  const [authBusy, setAuthBusy] = useState<boolean>(false);
  const [authError, setAuthError] = useState<string | null>(null);

  const [userAlias, setUserAlias] = useState<string>(() =>
    getStoredString('planealo_user_alias', '')
  );
  const [userAvatar, setUserAvatar] = useState<string>(() =>
    getStoredString('planealo_user_avatar', '⚡')
  );

  // ========================================
  // SALAS EN TIEMPO REAL (FIRESTORE)
  // ========================================
  const [livePlanId, setLivePlanId] = useState<string | null>(() => {
    if (typeof window === 'undefined') return null;
    const urlParams = new URLSearchParams(window.location.search);
    const idParam = urlParams.get('id');
    if (idParam) return idParam;
    try {
      return localStorage.getItem('planealo_active_plan_id');
    } catch {
      return null;
    }
  });
  const [livePlan, setLivePlan] = useState<LivePlanDoc | null>(null);
  const [liveParticipants, setLiveParticipants] = useState<LiveParticipantDoc[]>([]);
  const [creatingPlan, setCreatingPlan] = useState<boolean>(false);
  const [joiningRoom, setJoiningRoom] = useState<boolean>(false);
  const [sendingPulse, setSendingPulse] = useState<boolean>(false);
  const [finishingPlan, setFinishingPlan] = useState<boolean>(false);
  const [roomError, setRoomError] = useState<string | null>(null);
  const [toastMessage, setToastMessage] = useState<string | null>(null);
  const [arrivalBannerMessage, setArrivalBannerMessage] = useState<string | null>(null);

  // ========================================
  // GESTIÓN DE VISTAS, TEMA Y FORMULARIO
  // ========================================
  const [themeMode, setThemeMode] = useState<ThemeMode>(() => {
    const saved = getStoredString('planealo_theme_mode', 'dark');
    return saved === 'light' ? 'light' : 'dark';
  });
  const [welcomeImgFailed, setWelcomeImgFailed] = useState<boolean>(false);
  const [currentView, setCurrentView] = useState<string>('view-welcome');
  const [isGuestMode, setIsGuestMode] = useState<boolean>(false);
  const [guestJoined, setGuestJoined] = useState<boolean>(false);

  const [planTitle, setPlanTitle] = useState<string>('');
  const [selectedVibeText, setSelectedVibeText] = useState<string>('☕ Chill');
  const [whenOption, setWhenOption] = useState<WhenOption>('now');
  const [customTime, setCustomTime] = useState<string>('19:30');
  const [sharedWhenLabel, setSharedWhenLabel] = useState<string | null>(null);
  const [isAliasEditorOpen, setIsAliasEditorOpen] = useState<boolean>(false);
  const [locationMode, setLocationMode] = useState<LocationMode>('free');
  const [selectedAllyId, setSelectedAllyId] = useState<string | null>(null);
  const [activeAllyId, setActiveAllyId] = useState<string | null>(() => {
    if (typeof window === 'undefined') return null;
    const urlAlly = new URLSearchParams(window.location.search).get('ally');
    if (urlAlly) return urlAlly;
    try {
      const saved = localStorage.getItem('planealo_active_plan');
      if (saved) {
        const parsed = JSON.parse(saved);
        return parsed.allyId || null;
      }
    } catch {
      // safe fallback
    }
    return null;
  });
  const [allyAnchorCoords, setAllyAnchorCoords] = useState<[number, number]>(DEFAULT_MEETING_POINT);
  const [confirmingRedeem, setConfirmingRedeem] = useState<boolean>(false);
  const [liveClockText, setLiveClockText] = useState<string>(() =>
    new Date().toLocaleTimeString('es-ES', { hour12: false })
  );
  const [inviteSubtitle, setInviteSubtitle] = useState<string>(
    'Vibe: ☕ Chill · Ahora mismo · Plan en grupo'
  );
  const [activePlan, setActivePlan] = useState<PlanData | null>(() => {
    if (typeof window !== 'undefined') {
      try {
        const saved = localStorage.getItem('planealo_active_plan');
        return saved ? JSON.parse(saved) : null;
      } catch {
        return null;
      }
    }
    return null;
  });
  const [inviteUrl, setInviteUrl] = useState<string>(() => {
    if (typeof window !== 'undefined') {
      const idParam = new URLSearchParams(window.location.search).get('id');
      if (idParam) {
        return buildShortRoomUrl(idParam);
      }
      if (window.location.origin) {
        return `${window.location.origin}/`;
      }
    }
    return 'https://planealo-aqui.netlify.app/';
  });
  const [postalTitle, setPostalTitle] = useState<string>('Recuerdo en Grupo');
  const [currentStyle, setCurrentStyle] = useState<'postal' | 'collage' | 'meme'>('postal');
  const [uploadedPhoto, setUploadedPhoto] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const resolvedWhenLabel = useMemo(() => {
    if (whenOption === 'now') return 'Ahora mismo';
    if (whenOption === '30m') return 'En 30 min';
    return customTime ? computeExactPlanTimeLabel('custom', customTime) : 'Hora por definir';
  }, [whenOption, customTime]);

  const selectedAllyVenue = useMemo(() => getAllyVenueById(selectedAllyId), [selectedAllyId]);
  const activeAllyVenue = useMemo(() => getAllyVenueById(activeAllyId), [activeAllyId]);

  // ========================================
  // MOTOR DE GEOFENCING Y TELEMETRÍA GPS
  // ========================================
  const [targetCoords, setTargetCoords] = useState<[number, number]>(() => {
    if (typeof window !== 'undefined') {
      const urlParams = new URLSearchParams(window.location.search);
      const latParam = urlParams.get('lat');
      const lngParam = urlParams.get('lng');
      if (latParam && lngParam) {
        const pLat = parseFloat(latParam);
        const pLng = parseFloat(lngParam);
        if (!isNaN(pLat) && !isNaN(pLng)) {
          return [pLat, pLng];
        }
      }
      try {
        const saved = localStorage.getItem('planealo_active_plan');
        if (saved) {
          const parsed = JSON.parse(saved);
          if (parsed.lat && parsed.lng) {
            return [Number(parsed.lat), Number(parsed.lng)];
          }
        }
      } catch {
        // safe fallback
      }
    }
    return DEFAULT_MEETING_POINT;
  });

  const [isSelectingLocationMode, setIsSelectingLocationMode] = useState<boolean>(false);
  const [isMapPanning, setIsMapPanning] = useState<boolean>(false);
  const [placeQuery, setPlaceQuery] = useState<string>('');
  const [placeResults, setPlaceResults] = useState<PlaceSearchResult[]>([]);
  const [searchingPlaces, setSearchingPlaces] = useState<boolean>(false);
  const [selectedPlaceLabel, setSelectedPlaceLabel] = useState<string | null>(null);
  const [reversePlaceLabel, setReversePlaceLabel] = useState<string | null>(null);
  const [recentPlaces, setRecentPlaces] = useState<PlaceSearchResult[]>(() => getRecentPlaces());
  const [userCoords, setUserCoords] = useState<[number, number] | null>(null);
  const [gpsStatus, setGpsStatus] = useState<
    'searching' | 'calibrating' | 'ready' | 'denied' | 'unavailable'
  >('searching');
  const [gpsAccuracyMeters, setGpsAccuracyMeters] = useState<number | null>(null);
  const [hasCelebratedArrival, setHasCelebratedArrival] = useState<boolean>(false);

  const hasValidUserCoords =
    userCoords !== null &&
    Number.isFinite(userCoords[0]) &&
    Number.isFinite(userCoords[1]) &&
    userCoords[0] >= -90 &&
    userCoords[0] <= 90 &&
    userCoords[1] >= -180 &&
    userCoords[1] <= 180;

  const hasReliableGpsFix = gpsStatus === 'ready' && hasValidUserCoords;

  const distanceMeters: number | null = hasReliableGpsFix
    ? calculateHaversineDistanceMeters(
        userCoords[0],
        userCoords[1],
        targetCoords[0],
        targetCoords[1]
      )
    : null;

  const isInsideGeofence =
    hasReliableGpsFix &&
    userCoords !== null &&
    typeof distanceMeters === 'number' &&
    !Number.isNaN(distanceMeters) &&
    distanceMeters <= GEOFENCE_RADIUS_METERS;

  const distanceETA =
    gpsStatus === 'calibrating'
      ? {
          distanceLabel: 'Calibrando GPS',
          etaLabel: 'Calibrando precisión GPS...',
          isInside: false,
        }
      : distanceMeters === null
      ? {
          distanceLabel: 'Esperando GPS',
          etaLabel: 'Esperando señal GPS...',
          isInside: false,
        }
      : isInsideGeofence
      ? {
          ...formatDistanceETA(distanceMeters),
          etaLabel: '¡Estás en el punto!',
          isInside: true,
        }
      : formatDistanceETA(distanceMeters);

  // Leaflet map refs & layers
  const mapContainerRef = useRef<HTMLDivElement>(null);
  const mapInstanceRef = useRef<L.Map | null>(null);
  const userMarkerRef = useRef<L.Marker | null>(null);
  const targetMarkerRef = useRef<L.Marker | null>(null);
  const geofenceCircleRef = useRef<L.Circle | null>(null);
  const polylineRef = useRef<L.Polyline | null>(null);
  const otherMarkersRef = useRef<Record<string, L.Marker>>({});
  const watchIdRef = useRef<number | null>(null);

  // Telemetry, picker & toast refs
  const [telemetryRetryNonce, setTelemetryRetryNonce] = useState<number>(0);
  const lastTelemetrySyncAtRef = useRef<number>(0);
  const lastSyncedCoordsRef = useRef<[number, number] | null>(null);
  const telemetryInFlightRef = useRef<boolean>(false);
  const hasFreshWatchFixRef = useRef<boolean>(false);
  const hasNotifiedArrivalRef = useRef<boolean>(false);
  const notifiedRoomKeyRef = useRef<string | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const arrivalBannerTimerRef = useRef<number | null>(null);
  const targetCoordsRef = useRef<[number, number]>(targetCoords);
  const isSelectingLocationModeRef = useRef<boolean>(false);
  const prevParticipantStatusRef = useRef<Record<string, string>>({});
  const participantsInitializedRef = useRef<boolean>(false);
  const hasPannedForPlanRef = useRef<string | null>(null);
  const savedTargetBeforePickRef = useRef<[number, number] | null>(null);
  const isProgrammaticFlyRef = useRef<boolean>(false);
  const hasCelebratedChallengeRef = useRef<boolean>(false);
  const lastAuthErrorRef = useRef<string | null>(null);
  const hasManuallyPickedLocationRef = useRef<boolean>(
    typeof window !== 'undefined' &&
      Boolean(
        new URLSearchParams(window.location.search).get('lat') &&
          new URLSearchParams(window.location.search).get('lng')
      )
  );
  const toastTimerRef = useRef<number | null>(null);

  useEffect(() => {
    isSelectingLocationModeRef.current = isSelectingLocationMode;
  }, [isSelectingLocationMode]);

  useEffect(() => {
    targetCoordsRef.current = targetCoords;
  }, [targetCoords]);

  useEffect(() => {
    if (typeof document === 'undefined') return;
    document.documentElement.dataset.theme = themeMode;
    document.documentElement.classList.toggle('dark', themeMode === 'dark');
    try {
      localStorage.setItem('planealo_theme_mode', themeMode);
    } catch {
      // safe fallback
    }
    const metaTheme = document.querySelector('meta[name="theme-color"]');
    if (metaTheme) {
      metaTheme.setAttribute('content', themeMode === 'dark' ? '#0B111E' : '#F4F7FB');
    }
  }, [themeMode]);

  const toggleThemeMode = () => {
    setThemeMode((prev) => {
      const next: ThemeMode = prev === 'dark' ? 'light' : 'dark';
      showToast(next === 'dark' ? '🌙 Modo Noche Urbano activado' : '☀️ Modo Día para exteriores activado');
      return next;
    });
  };

  const showToast = (msg: string) => {
    setToastMessage(msg);
    if (toastTimerRef.current) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => {
      setToastMessage(null);
    }, 2800);
  };

  const showArrivalBanner = (msg: string) => {
    setArrivalBannerMessage(msg);
    if (arrivalBannerTimerRef.current) {
      window.clearTimeout(arrivalBannerTimerRef.current);
    }
    arrivalBannerTimerRef.current = window.setTimeout(() => {
      setArrivalBannerMessage(null);
    }, 5500);
  };

  const unlockAudioContext = () => {
    if (typeof window === 'undefined') return null;
    try {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AudioCtx) return null;
      if (!audioCtxRef.current || audioCtxRef.current.state === 'closed') {
        audioCtxRef.current = new AudioCtx();
      }
      if (audioCtxRef.current.state === 'suspended') {
        void audioCtxRef.current.resume().catch(() => {});
      }
      return audioCtxRef.current;
    } catch {
      return null;
    }
  };

  const playArrivalConfirmationTone = () => {
    const ctx = unlockAudioContext();
    if (!ctx) return;
    try {
      const now = ctx.currentTime;
      const notes = [
        { freq: 587.33, start: 0, dur: 0.14 },
        { freq: 880, start: 0.11, dur: 0.28 },
      ];
      notes.forEach(({ freq, start, dur }) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(freq, now + start);
        gain.gain.setValueAtTime(0.0001, now + start);
        gain.gain.exponentialRampToValueAtTime(0.11, now + start + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + start + dur);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(now + start);
        osc.stop(now + start + dur + 0.02);
      });
    } catch {
      // safe fallback if Web Audio API is restricted
    }
  };

  const requestFriendlyNotificationPermission = async () => {
    if (typeof window === 'undefined' || !('Notification' in window)) return;
    if (Notification.permission === 'default') {
      try {
        const result = await Notification.requestPermission();
        if (result === 'granted') {
          showToast('🔔 Alertas de llegada activadas');
        }
      } catch {
        // safe fallback on restricted browsers
      }
    }
  };

  const sendNativeArrivalNotification = (titleText: string, planKey: string) => {
    if (typeof window === 'undefined' || !('Notification' in window)) return;
    if (Notification.permission !== 'granted') return;

    const notifTitle = '📍 ¡Ya estás en el punto!';
    const options: NotificationOptions = {
      body: `Has entrado al perímetro de ${titleText}. Tu llegada está confirmada.`,
      tag: `arrival-${planKey}`,
    };

    try {
      new Notification(notifTitle, options);
    } catch {
      if ('serviceWorker' in navigator) {
        navigator.serviceWorker.ready
          .then((reg) => reg.showNotification(notifTitle, options))
          .catch(() => {});
      }
    }
  };

  // Persist alias & avatar locally
  const updateUserAlias = (nextAlias: string) => {
    setUserAlias(nextAlias);
    try {
      localStorage.setItem('planealo_user_alias', nextAlias);
    } catch {
      // ignore storage errors
    }
  };

  const updateUserAvatar = (nextAvatar: string) => {
    setUserAvatar(nextAvatar);
    try {
      localStorage.setItem('planealo_user_avatar', nextAvatar);
    } catch {
      // ignore storage errors
    }
  };

  const resolvedAlias = useMemo(() => {
    const clean = userAlias.trim();
    if (clean) return clean.slice(0, 40);
    if (authUser?.displayName) return authUser.displayName.split(' ')[0].slice(0, 40);
    return 'Explorador';
  }, [userAlias, authUser]);

  // ========================================
  // SUSCRIPCIÓN FIREBASE AUTH + REDIRECT MÓVIL
  // ========================================
  useEffect(() => {
    completeGoogleRedirectSignIn()
      .then((cred) => {
        if (cred?.user) {
          showToast(`Conectado como ${cred.user.displayName || 'Usuario'} ⚡`);
          try {
            const rawDraft = sessionStorage.getItem('planealo_pending_create_draft');
            if (rawDraft) {
              sessionStorage.removeItem('planealo_pending_create_draft');
              const draft = JSON.parse(rawDraft);
              if (typeof draft.title === 'string') setPlanTitle(draft.title);
              if (draft.vibe) setSelectedVibeText(draft.vibe);
              if (draft.whenOption) setWhenOption(draft.whenOption);
              if (draft.customTime) setCustomTime(draft.customTime);
              if (draft.locationMode === 'ally' || draft.locationMode === 'free') {
                setLocationMode(draft.locationMode);
              }
              if (draft.selectedAllyId) setSelectedAllyId(draft.selectedAllyId);
              if (typeof draft.lat === 'number' && typeof draft.lng === 'number') {
                hasManuallyPickedLocationRef.current = Boolean(draft.manualLocation);
                setTargetCoords([draft.lat, draft.lng]);
              }
              if (draft.placeLabel) setSelectedPlaceLabel(draft.placeLabel);
              switchView('view-create');
            }
          } catch {
            // safe fallback
          }
        }
      })
      .catch((err: unknown) => {
        const code = (err as { code?: string })?.code || '';
        if (code) {
          setAuthError(`No se pudo completar el acceso con Google (${code}).`);
        }
      });

    const unsubscribe = onAuthStateChanged(auth, (user) => {
      setAuthUser(user);
      setAuthReady(true);
      if (user) {
        setAuthError(null);
        try {
          const existingAlias = localStorage.getItem('planealo_user_alias');
          if (!existingAlias && user.displayName) {
            const first = user.displayName.split(' ')[0].slice(0, 32);
            setUserAlias(first);
            localStorage.setItem('planealo_user_alias', first);
          }
        } catch {
          // safe fallback
        }
      }
    });
    return () => unsubscribe();
  }, []);

  const formatAuthError = (err: unknown): string => {
    const code = (err as { code?: string })?.code || '';
    const host = typeof window !== 'undefined' ? window.location.hostname : '';

    if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') {
      return 'Inicio de sesión cancelado. Conecta tu Google para sincronizar la sala.';
    }
    if (code === 'auth/popup-blocked') {
      return isRunningInIframe()
        ? 'Tu celular bloqueó el popup dentro de esta vista. Toca "Abrir en navegador" para iniciar con Google.'
        : 'Tu navegador bloqueó la ventana de Google. Activa ventanas emergentes o abre en Chrome/Safari.';
    }
    if (code === 'auth/unauthorized-domain') {
      return `El dominio "${host}" no está autorizado en Firebase Auth (${code}).`;
    }
    if (code === 'auth/operation-not-supported-in-this-environment' || code === 'auth/web-storage-unsupported') {
      return 'Este navegador integrado (ej. WhatsApp/vista previa) restringe el login. Ábrelo en Chrome o Safari.';
    }
    if (code === 'auth/network-request-failed') {
      return 'Error de conexión con Google. Verifica tu internet e intenta nuevamente.';
    }
    return `No se pudo iniciar sesión con Google (${code || 'error de navegador'}).`;
  };

  const handleGoogleLogin = async (): Promise<User | null> => {
    setAuthBusy(true);
    setAuthError(null);
    lastAuthErrorRef.current = null;
    try {
      const cred = await signInWithGoogle();
      if (!cred) {
        // signInWithRedirect en curso en navegador móvil
        return null;
      }
      showToast(`Conectado como ${cred.user.displayName || 'Usuario'} ⚡`);
      return cred.user;
    } catch (err: unknown) {
      const msg = formatAuthError(err);
      lastAuthErrorRef.current = msg;
      setAuthError(msg);
      showToast(msg);
      return null;
    } finally {
      setAuthBusy(false);
    }
  };

  const handleSignOut = async () => {
    try {
      await signOutUser();
      setLiveParticipants([]);
      showToast('Sesión cerrada');
    } catch {
      showToast('No se pudo cerrar sesión');
    }
  };

  // ========================================
  // GPS REAL ESTRICTO (ALTA PRECISIÓN <= 100m, SIN CACHÉ)
  // ========================================
  const MAX_ALLOWED_GPS_ACCURACY_METERS = 100;
  const STRICT_GEO_OPTIONS: PositionOptions = {
    enableHighAccuracy: true,
    maximumAge: 0,
    timeout: 10000,
  };

  const applyGeoPosition = (position: GeolocationPosition, isFreshHighAccuracyFix = false): boolean => {
    const { latitude, longitude, accuracy } = position.coords;
    const validLatLng =
      Number.isFinite(latitude) &&
      Number.isFinite(longitude) &&
      latitude >= -90 &&
      latitude <= 90 &&
      longitude >= -180 &&
      longitude <= 180;
    const validAccuracy = typeof accuracy === 'number' && Number.isFinite(accuracy) && accuracy >= 0;

    // Ignorar lecturas de baja precisión (> 100m) y mantener calibración hasta lectura confiable
    if (!validLatLng || !validAccuracy || accuracy > MAX_ALLOWED_GPS_ACCURACY_METERS) {
      setGpsAccuracyMeters(validAccuracy ? Math.round(accuracy) : null);
      setGpsStatus('calibrating');
      return false;
    }

    const nextUser: [number, number] = [latitude, longitude];
    if (isFreshHighAccuracyFix) {
      hasFreshWatchFixRef.current = true;
    }
    setUserCoords(nextUser);
    setGpsAccuracyMeters(Math.round(accuracy));
    setGpsStatus('ready');
    if (
      !hasManuallyPickedLocationRef.current &&
      !isSelectingLocationModeRef.current &&
      !livePlanId
    ) {
      setTargetCoords(nextUser);
    }
    return true;
  };

  const clearLocalGpsSignal = (nextStatus: 'denied' | 'unavailable' | 'searching') => {
    hasFreshWatchFixRef.current = false;
    setUserCoords(null);
    setGpsAccuracyMeters(null);
    setGpsStatus(nextStatus);
  };

  const refreshCurrentGps = (showFeedback = false) => {
    if (typeof navigator === 'undefined' || !('geolocation' in navigator)) {
      clearLocalGpsSignal('unavailable');
      return;
    }

    setGpsStatus((prev) => (prev === 'ready' || prev === 'calibrating' ? prev : 'searching'));

    navigator.geolocation.getCurrentPosition(
      (position) => {
        const accepted = applyGeoPosition(position, true);
        if (showFeedback) {
          showToast(
            accepted
              ? 'Ubicación GPS verificada 🎯'
              : 'Calibrando precisión GPS (esperando lectura ≤100m)...'
          );
        }
      },
      (err) => {
        if (err.code === err.PERMISSION_DENIED) {
          clearLocalGpsSignal('denied');
          if (showFeedback) {
            showToast('Activa el permiso de Ubicación en tu navegador para detectar tu llegada');
          }
        } else if (err.code === err.POSITION_UNAVAILABLE) {
          clearLocalGpsSignal('unavailable');
          if (showFeedback) {
            showToast('Señal GPS no disponible en este momento');
          }
        } else {
          clearLocalGpsSignal('searching');
          if (showFeedback) {
            showToast('Esperando señal GPS de alta precisión...');
          }
        }
      },
      STRICT_GEO_OPTIONS
    );
  };

  useEffect(() => {
    if (typeof navigator === 'undefined' || !('geolocation' in navigator)) {
      clearLocalGpsSignal('unavailable');
      return;
    }

    let cancelled = false;

    const watchId = navigator.geolocation.watchPosition(
      (position) => {
        if (!cancelled) {
          applyGeoPosition(position, true);
        }
      },
      (err) => {
        if (cancelled) return;
        if (err.code === err.PERMISSION_DENIED) {
          clearLocalGpsSignal('denied');
        } else if (err.code === err.POSITION_UNAVAILABLE) {
          clearLocalGpsSignal('unavailable');
        } else {
          // TIMEOUT u otra pérdida temporal de señal
          clearLocalGpsSignal('searching');
        }
      },
      STRICT_GEO_OPTIONS
    );
    watchIdRef.current = watchId;

    // Revalidar GPS sin caché al volver de WhatsApp o desbloquear el celular
    const handleResume = () => {
      if (document.visibilityState === 'visible') {
        refreshCurrentGps(false);
      }
    };
    document.addEventListener('visibilitychange', handleResume);
    window.addEventListener('focus', handleResume);

    return () => {
      cancelled = true;
      navigator.geolocation.clearWatch(watchId);
      document.removeEventListener('visibilitychange', handleResume);
      window.removeEventListener('focus', handleResume);
    };
  }, []);

  // Trigger único de notificación al entrar al perímetro real (<= 50m con accuracy <= 100m)
  const activeArrivalPlanKey = livePlanId || (activePlan ? `local_${activePlan.title}` : null);
  const isArrivedWithValidFix = useMemo(() => {
    if (
      !hasReliableGpsFix ||
      !userCoords ||
      distanceMeters === null ||
      gpsAccuracyMeters === null ||
      gpsAccuracyMeters > MAX_ALLOWED_GPS_ACCURACY_METERS
    ) {
      return false;
    }
    return hasArrived(
      {
        lat: userCoords[0],
        lng: userCoords[1],
        distanceMeters,
      },
      targetCoords
    );
  }, [hasReliableGpsFix, userCoords, distanceMeters, gpsAccuracyMeters, targetCoords]);

  useEffect(() => {
    if (!activeArrivalPlanKey) {
      notifiedRoomKeyRef.current = null;
      hasNotifiedArrivalRef.current = false;
      setHasCelebratedArrival(false);
      return;
    }

    if (notifiedRoomKeyRef.current !== activeArrivalPlanKey) {
      notifiedRoomKeyRef.current = activeArrivalPlanKey;
      try {
        hasNotifiedArrivalRef.current =
          sessionStorage.getItem(`planealo_notified_${activeArrivalPlanKey}`) === '1';
      } catch {
        hasNotifiedArrivalRef.current = false;
      }
      setHasCelebratedArrival(hasNotifiedArrivalRef.current);
    }
  }, [activeArrivalPlanKey]);

  useEffect(() => {
    const canNotifyRoom =
      Boolean(activeArrivalPlanKey) &&
      livePlan?.status !== 'finished' &&
      !isSelectingLocationMode;

    // Si salió físicamente del perímetro (> 50m con lectura confiable), reiniciar para volver a notificar al reingresar
    if (hasReliableGpsFix && distanceMeters !== null && distanceMeters > GEOFENCE_RADIUS_METERS) {
      if (hasNotifiedArrivalRef.current || hasCelebratedArrival) {
        hasNotifiedArrivalRef.current = false;
        setHasCelebratedArrival(false);
        if (activeArrivalPlanKey) {
          try {
            sessionStorage.removeItem(`planealo_notified_${activeArrivalPlanKey}`);
          } catch {
            // safe fallback
          }
        }
      }
      return;
    }

    if (
      canNotifyRoom &&
      isArrivedWithValidFix &&
      hasFreshWatchFixRef.current &&
      !hasNotifiedArrivalRef.current
    ) {
      hasNotifiedArrivalRef.current = true;
      setHasCelebratedArrival(true);

      if (activeArrivalPlanKey) {
        try {
          sessionStorage.setItem(`planealo_notified_${activeArrivalPlanKey}`, '1');
        } catch {
          // safe fallback
        }
      }

      const activeTitle = (
        livePlan?.title ||
        activePlan?.title ||
        planTitle ||
        'Plan en grupo'
      ).trim();

      confetti({
        particleCount: 55,
        spread: 65,
        origin: { y: 0.6 },
        colors: ['#CCFF00', '#FFFFFF', '#25D366'],
      });

      if (typeof navigator !== 'undefined' && 'vibrate' in navigator) {
        try {
          navigator.vibrate([200, 100, 200]);
        } catch {
          // safe fallback
        }
      }

      playArrivalConfirmationTone();
      showArrivalBanner(`📍 ¡Llegaste al punto! Check-in confirmado en ${activeTitle}`);
      sendNativeArrivalNotification(activeTitle, livePlanId || 'local');
    }
  }, [
    activeArrivalPlanKey,
    isArrivedWithValidFix,
    hasReliableGpsFix,
    distanceMeters,
    hasCelebratedArrival,
    isSelectingLocationMode,
    livePlan?.status,
    livePlan?.title,
    livePlanId,
    activePlan?.title,
    planTitle,
  ]);

  // ========================================
  // RUTEO INICIAL POR URL
  // ========================================
  useEffect(() => {
    if (typeof window === 'undefined') return;

    const urlParams = new URLSearchParams(window.location.search);
    const idParam = urlParams.get('id');
    const titleParam = urlParams.get('t');
    const vibeParam = urlParams.get('v');
    const whenParam = urlParams.get('w');
    const allyParam = urlParams.get('ally');
    const latParam = urlParams.get('lat');
    const lngParam = urlParams.get('lng');
    const planParam = urlParams.get('plan');
    const seenWelcome = localStorage.getItem('planealo_onboarding_seen');
    const origin = window.location.origin || 'https://planealo-aqui.netlify.app';
    const decodedWhen = whenParam ? decodeURIComponent(whenParam) : null;
    if (decodedWhen) {
      setSharedWhenLabel(decodedWhen);
    }
    if (allyParam) {
      setLocationMode('ally');
      setActiveAllyId(allyParam);
      setSelectedAllyId(allyParam);
    }

    if (latParam && lngParam) {
      const pLat = parseFloat(latParam);
      const pLng = parseFloat(lngParam);
      if (!isNaN(pLat) && !isNaN(pLng)) {
        hasManuallyPickedLocationRef.current = true;
        setTargetCoords([pLat, pLng]);
      }
    }

    const whenQuery = decodedWhen ? `&w=${encodeURIComponent(decodedWhen)}` : '';
    const allyQuery = allyParam ? `&ally=${encodeURIComponent(allyParam)}` : '';
    const whenDisplay = decodedWhen ? ` · 🕒 ${decodedWhen}` : '';

    if (idParam) {
      setLivePlanId(idParam);
      setIsGuestMode(true);
      setInviteUrl(buildShortRoomUrl(idParam));

      // Respaldo silencioso para enlaces antiguos con parámetros inline mientras Firestore sincroniza
      if (titleParam || vibeParam) {
        const decodedTitle = titleParam ? decodeURIComponent(titleParam) : 'Plan en grupo';
        const decodedVibe = vibeParam ? decodeURIComponent(vibeParam) : '☕ Chill';
        setPlanTitle(decodedTitle);
        setSelectedVibeText(decodedVibe);
        setInviteSubtitle(`Vibe: ${decodedVibe}${whenDisplay} · ${decodedTitle}`);
        setPostalTitle(decodedTitle);
      } else {
        setInviteSubtitle('Conectando con la sala en vivo...');
      }
      switchView('view-invite');
    } else if (titleParam || vibeParam) {
      // Respaldo silencioso para enlaces antiguos sin ?id=
      const decodedTitle = titleParam ? decodeURIComponent(titleParam) : 'Plan en grupo';
      const decodedVibe = vibeParam ? decodeURIComponent(vibeParam) : '☕ Chill';
      setPlanTitle(decodedTitle);
      setSelectedVibeText(decodedVibe);
      setInviteSubtitle(`Vibe: ${decodedVibe}${whenDisplay} · ${decodedTitle}`);
      setPostalTitle(decodedTitle);
      setIsGuestMode(true);
      const lat = latParam || targetCoords[0].toFixed(5);
      const lng = lngParam || targetCoords[1].toFixed(5);
      setInviteUrl(
        `${origin}/?t=${encodeURIComponent(decodedTitle)}&v=${encodeURIComponent(
          decodedVibe
        )}${whenQuery}${allyQuery}&lat=${lat}&lng=${lng}`
      );
      switchView('view-invite');
    } else if (planParam) {
      loadSharedPlan(planParam);
      setIsGuestMode(true);
      switchView('view-invite');
    } else if (seenWelcome) {
      switchView('view-map');
    } else {
      switchView('view-welcome');
    }
  }, []);

  // ========================================
  // SUSCRIPCIÓN FIRESTORE EN TIEMPO REAL
  // ========================================
  useEffect(() => {
    if (!authReady || !authUser || !livePlanId) {
      return;
    }

    setRoomError(null);

    const unsubPlan = subscribeToPlan(
      livePlanId,
      (plan) => {
        if (!plan) {
          setLivePlan(null);
          const urlId = new URLSearchParams(window.location.search).get('id');
          if (!urlId) {
            try {
              localStorage.removeItem('planealo_active_plan_id');
              localStorage.removeItem('planealo_active_plan');
            } catch {
              // ignore
            }
            setActivePlan(null);
            setLivePlanId(null);
          } else {
            setRoomError('Esta sala no existe o el enlace ya no está disponible.');
          }
          return;
        }

        setLivePlan(plan);
        setPlanTitle(plan.title);
        setSelectedVibeText(plan.vibe);

        const urlParamsNow = new URLSearchParams(window.location.search);
        const urlWhen = urlParamsNow.get('w');
        const urlAlly = urlParamsNow.get('ally');

        // Fuente de verdad en Firestore (con respaldo silencioso solo para salas antiguas)
        const activeWhen =
          plan.scheduledTime ||
          (urlWhen ? decodeURIComponent(urlWhen) : null) ||
          sharedWhenLabel ||
          activePlan?.when ||
          null;

        const resolvedMode: LocationMode =
          plan.mode === 'ally'
            ? 'ally'
            : plan.mode === 'free'
            ? 'free'
            : plan.allyId || urlAlly || activePlan?.allyId
            ? 'ally'
            : 'free';

        const resolvedAlly =
          resolvedMode === 'ally'
            ? plan.allyId || urlAlly || activePlan?.allyId || null
            : null;

        setLocationMode(resolvedMode);
        setActiveAllyId(resolvedAlly);
        setSelectedAllyId(resolvedAlly);
        if (activeWhen) {
          setSharedWhenLabel(activeWhen);
        }

        const whenPart = activeWhen ? ` · 🕒 ${activeWhen}` : '';
        setInviteSubtitle(`Vibe: ${plan.vibe}${whenPart} · ${plan.title}`);
        setPostalTitle(plan.title);
        hasManuallyPickedLocationRef.current = true;
        setTargetCoords([plan.targetLat, plan.targetLng]);

        if (plan.status === 'active') {
          const planData: PlanData = {
            title: plan.title,
            vibe: plan.vibe,
            when: activeWhen || undefined,
            mode: resolvedMode,
            allyId: resolvedAlly || undefined,
            lat: plan.targetLat,
            lng: plan.targetLng,
          };
          setActivePlan(planData);
          try {
            localStorage.setItem('planealo_active_plan', JSON.stringify(planData));
            localStorage.setItem('planealo_active_plan_id', plan.id);
          } catch {
            // ignore
          }
        } else {
          setActivePlan(null);
        }

        setInviteUrl(buildShortRoomUrl(plan.id));

        if (
          mapInstanceRef.current &&
          !isSelectingLocationModeRef.current &&
          hasPannedForPlanRef.current !== plan.id
        ) {
          hasPannedForPlanRef.current = plan.id;
          mapInstanceRef.current.panTo([plan.targetLat, plan.targetLng], { animate: true });
        }
      },
      () => {
        setRoomError('No se pudo sincronizar la sala en tiempo real.');
      }
    );

    participantsInitializedRef.current = false;
    prevParticipantStatusRef.current = {};

    const unsubParticipants = subscribeToParticipants(
      livePlanId,
      (participants) => {
        setLiveParticipants(participants);

        // Detectar llegadas reales nuevas en tiempo real para notificar a todos en sala
        const nextMap: Record<string, string> = {};
        participants.forEach((p) => {
          const validArrived =
            isAtPoint(p, targetCoordsRef.current) && p.status === 'arrived';
          nextMap[p.uid] = validArrived ? 'arrived' : 'on_the_way';
          const prevStatus = prevParticipantStatusRef.current[p.uid];
          if (
            participantsInitializedRef.current &&
            validArrived &&
            prevStatus !== 'arrived' &&
            p.uid !== authUser.uid
          ) {
            showToast(`📍 ¡${p.avatar || '⚡'} ${p.name} acaba de llegar al punto!`);
            confetti({
              particleCount: 35,
              spread: 55,
              origin: { y: 0.65 },
              colors: ['#CCFF00', '#FFFFFF', '#25D366'],
            });
          }
        });
        prevParticipantStatusRef.current = nextMap;
        participantsInitializedRef.current = true;
      },
      () => {
        setRoomError('No se pudo leer la lista de participantes.');
      }
    );

    return () => {
      unsubPlan();
      unsubParticipants();
    };
  }, [authReady, authUser, livePlanId]);

  const myParticipantRecord = useMemo(
    () => (authUser ? liveParticipants.find((p) => p.uid === authUser.uid) || null : null),
    [authUser, liveParticipants]
  );

  const hasJoinedCurrentRoom = Boolean(myParticipantRecord);
  const isHostOfCurrentPlan = Boolean(
    authUser && livePlan && livePlan.hostId === authUser.uid
  );

  useEffect(() => {
    setGuestJoined(hasJoinedCurrentRoom);
  }, [hasJoinedCurrentRoom]);

  // ========================================
  // SINCRONIZACIÓN DE TELEMETRÍA GPS REAL EN VIVO
  // ========================================
  useEffect(() => {
    if (!authUser || !livePlanId || !myParticipantRecord || livePlan?.status !== 'active') {
      return;
    }
    if (telemetryInFlightRef.current) {
      return;
    }

    const docHasCoords = hasValidParticipantCoords(myParticipantRecord);
    const hasResidualSessionState =
      docHasCoords ||
      myParticipantRecord.atPoint === true ||
      myParticipantRecord.status === 'arrived' ||
      myParticipantRecord.status === 'on_the_way';

    // 1. Si aún no tenemos un watchPosition real en esta sesión, limpiar cualquier estado residual de sesiones previas
    if (!hasFreshWatchFixRef.current) {
      const pendingStatus =
        gpsStatus === 'calibrating'
          ? ('Calibrando precisión GPS...' as const)
          : ('Esperando señal GPS...' as const);

      if (hasResidualSessionState || myParticipantRecord.status !== pendingStatus) {
        telemetryInFlightRef.current = true;
        syncMyTelemetry({
          planId: livePlanId,
          uid: authUser.uid,
          lat: null,
          lng: null,
          distanceMeters: null,
          etaLabel: pendingStatus,
          isInside: false,
          pendingStatus,
        })
          .then(() => {
            lastSyncedCoordsRef.current = null;
            lastTelemetrySyncAtRef.current = Date.now();
          })
          .catch(() => {
            // reintento en siguiente ciclo
          })
          .finally(() => {
            telemetryInFlightRef.current = false;
          });
      }
      return;
    }

    // 2. Si la lectura actual supera los 100m de precisión, NO actualizar coordenadas ni evaluar dentro de geocerca
    if (gpsStatus === 'calibrating') {
      return;
    }

    // 3. Si el usuario revocó permisos o perdió la señal GPS, limpiar coordenadas en Firestore a null
    if (!hasReliableGpsFix || userCoords === null || distanceMeters === null) {
      if (hasResidualSessionState) {
        telemetryInFlightRef.current = true;
        syncMyTelemetry({
          planId: livePlanId,
          uid: authUser.uid,
          lat: null,
          lng: null,
          distanceMeters: null,
          etaLabel: 'Esperando señal GPS...',
          isInside: false,
          pendingStatus: 'Esperando señal GPS...',
        })
          .then(() => {
            lastSyncedCoordsRef.current = null;
            lastTelemetrySyncAtRef.current = Date.now();
          })
          .catch(() => {
            // reintento en siguiente ciclo
          })
          .finally(() => {
            telemetryInFlightRef.current = false;
          });
      }
      return;
    }

    const expectedStatus = isInsideGeofence ? 'arrived' : 'on_the_way';
    const statusMismatch =
      myParticipantRecord.status !== expectedStatus ||
      Boolean(myParticipantRecord.atPoint) !== isInsideGeofence;
    const now = Date.now();
    const elapsed = now - lastTelemetrySyncAtRef.current;
    const distMoved = lastSyncedCoordsRef.current
      ? calculateHaversineDistanceMeters(
          lastSyncedCoordsRef.current[0],
          lastSyncedCoordsRef.current[1],
          userCoords[0],
          userCoords[1]
        )
      : 9999;

    const shouldSync = !docHasCoords || statusMismatch || distMoved >= 12 || elapsed >= 4000;
    if (!shouldSync) {
      return;
    }

    let retryTimer: number | undefined;
    telemetryInFlightRef.current = true;

    syncMyTelemetry({
      planId: livePlanId,
      uid: authUser.uid,
      lat: userCoords[0],
      lng: userCoords[1],
      distanceMeters,
      etaLabel: distanceETA.etaLabel,
      isInside: isInsideGeofence,
    })
      .then(() => {
        lastSyncedCoordsRef.current = [userCoords[0], userCoords[1]];
        lastTelemetrySyncAtRef.current = Date.now();
      })
      .catch(() => {
        // Si falló por carrera de creación o red momentánea, reintentar automáticamente
        retryTimer = window.setTimeout(() => {
          setTelemetryRetryNonce((n) => n + 1);
        }, 2000);
      })
      .finally(() => {
        telemetryInFlightRef.current = false;
      });

    return () => {
      if (retryTimer) window.clearTimeout(retryTimer);
    };
  }, [
    authUser,
    livePlanId,
    myParticipantRecord,
    livePlan?.status,
    userCoords,
    hasReliableGpsFix,
    gpsStatus,
    distanceMeters,
    distanceETA.etaLabel,
    isInsideGeofence,
    telemetryRetryNonce,
  ]);

  // ========================================
  // INICIALIZACIÓN DEL MAPA LEAFLET
  // ========================================
  useEffect(() => {
    if (!mapContainerRef.current) return;

    if (!mapInstanceRef.current) {
      const map = L.map(mapContainerRef.current, {
        zoomControl: false,
      }).setView(targetCoords, 16);

      L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
        attribution: '&copy; OpenStreetMap',
        maxZoom: 19,
      }).addTo(map);

      mapInstanceRef.current = map;
    }

    const timer = setTimeout(() => {
      if (mapInstanceRef.current) {
        mapInstanceRef.current.invalidateSize();
      }
    }, 300);

    return () => clearTimeout(timer);
  }, []);

  // Actualización reactiva de capas de Geocerca en el mapa
  useEffect(() => {
    if (!mapInstanceRef.current) return;
    const map = mapInstanceRef.current;
    const isLight = themeMode === 'light';
    const accentHex = isLight ? '#4D7C0F' : '#BEF264';
    const fillHex = isLight ? '#65A30D' : '#BEF264';
    const surfaceBg = isLight ? '#FFFFFF' : '#131C2D';
    const ringBg = isLight ? '#F8FAFC' : '#0B111E';
    const mutedHex = isLight ? '#475569' : '#94A3B8';

    // 1. Radio de Geocerca (Círculo de 50 metros)
    if (!geofenceCircleRef.current) {
      geofenceCircleRef.current = L.circle(targetCoords, {
        radius: GEOFENCE_RADIUS_METERS,
        color: accentHex,
        fillColor: fillHex,
        fillOpacity: isLight ? 0.16 : 0.14,
        weight: 2,
        dashArray: '6, 8',
      }).addTo(map);
    } else {
      geofenceCircleRef.current.setLatLng(targetCoords);
      geofenceCircleRef.current.setStyle({
        color: accentHex,
        fillColor: fillHex,
        fillOpacity: isLight ? 0.16 : 0.14,
      });
    }

    // 2. Marcador del Punto de Encuentro (Destino dinámico y arrastrable)
    const targetHtml = `
      <div style="background: ${surfaceBg}; border: 2px solid ${accentHex}; border-radius: 50%; width: 40px; height: 40px; display: flex; align-items: center; justify-content: center; box-shadow: 0 0 16px ${
      isLight ? 'rgba(77,124,15,0.3)' : 'rgba(190,242,100,0.45)'
    }; font-size: 20px; cursor: move;">
        📍
      </div>
    `;
    const targetPopupHtml = `
      <div style="text-align: center; padding: 4px;">
        <b style="color: ${accentHex}; font-size: 13px;">Punto de Encuentro 📍</b>
        <p style="color: ${mutedHex}; font-size: 11px; margin-top: 2px;">Arrastra o toca para reubicar</p>
      </div>
    `;
    if (!targetMarkerRef.current) {
      const targetIcon = L.divIcon({
        className: 'custom-target-marker',
        html: targetHtml,
        iconSize: [40, 40],
        iconAnchor: [20, 20],
      });
      targetMarkerRef.current = L.marker(targetCoords, { icon: targetIcon, draggable: true })
        .addTo(map)
        .bindPopup(targetPopupHtml);

      targetMarkerRef.current.on('dragend', (e) => {
        const marker = e.target as L.Marker;
        const pos = marker.getLatLng();
        hasManuallyPickedLocationRef.current = true;
        setSelectedPlaceLabel(null);
        setTargetCoords([pos.lat, pos.lng]);
      });
    } else {
      targetMarkerRef.current.setLatLng(targetCoords);
      targetMarkerRef.current.setIcon(
        L.divIcon({
          className: 'custom-target-marker',
          html: targetHtml,
          iconSize: [40, 40],
          iconAnchor: [20, 20],
        })
      );
      targetMarkerRef.current.setPopupContent(targetPopupHtml);
    }

    // Ocultar el pin clásico mientras está activa la mira fija central
    targetMarkerRef.current.setOpacity(isSelectingLocationMode ? 0 : 1);

    // 3. Marcador del Usuario con ping (solo si tiene señal GPS real confiable <= 100m)
    if (hasReliableGpsFix && userCoords !== null) {
      const userPinHex = isLight ? '#65A30D' : '#BEF264';
      const userIconHtml = `
        <div style="position: relative; width: 36px; height: 36px; display: flex; align-items: center; justify-content: center;">
          <div style="position: absolute; width: 36px; height: 36px; border-radius: 50%; background: ${userPinHex}; opacity: 0.3; animation: ping 2s cubic-bezier(0, 0, 0.2, 1) infinite;"></div>
          <div style="position: absolute; width: 20px; height: 20px; border-radius: 50%; background: ${userPinHex}; border: 3px solid ${ringBg}; box-shadow: 0 0 12px ${userPinHex};"></div>
        </div>
      `;
      const userPopupHtml = `
        <div style="text-align: center; padding: 2px;">
          <b style="color: ${accentHex}; font-size: 13px;">Tú estás aquí ✨</b>
          <p style="color: ${mutedHex}; font-size: 11px; margin-top: 2px;">Distancia: ${distanceETA.distanceLabel} (${distanceETA.etaLabel})</p>
        </div>
      `;
      if (!userMarkerRef.current) {
        const neonIcon = L.divIcon({
          className: 'custom-neon-marker',
          html: userIconHtml,
          iconSize: [36, 36],
          iconAnchor: [18, 18],
        });
        userMarkerRef.current = L.marker(userCoords, { icon: neonIcon })
          .addTo(map)
          .bindPopup(userPopupHtml);
      } else {
        userMarkerRef.current.setLatLng(userCoords);
        userMarkerRef.current.setIcon(
          L.divIcon({
            className: 'custom-neon-marker',
            html: userIconHtml,
            iconSize: [36, 36],
            iconAnchor: [18, 18],
          })
        );
        userMarkerRef.current.setPopupContent(userPopupHtml);
      }

      // 4. Línea de proximidad discontinua (solo si está fuera de la geocerca)
      if (!isInsideGeofence) {
        if (!polylineRef.current) {
          polylineRef.current = L.polyline([userCoords, targetCoords], {
            color: accentHex,
            weight: 2,
            dashArray: '5, 8',
            opacity: isLight ? 0.72 : 0.6,
          }).addTo(map);
        } else {
          polylineRef.current.setLatLngs([userCoords, targetCoords]);
          polylineRef.current.setStyle({
            color: accentHex,
            opacity: isLight ? 0.72 : 0.6,
          });
        }
      } else if (polylineRef.current) {
        map.removeLayer(polylineRef.current);
        polylineRef.current = null;
      }
    } else {
      if (userMarkerRef.current) {
        map.removeLayer(userMarkerRef.current);
        userMarkerRef.current = null;
      }
      if (polylineRef.current) {
        map.removeLayer(polylineRef.current);
        polylineRef.current = null;
      }
    }
  }, [
    userCoords,
    hasReliableGpsFix,
    targetCoords,
    isInsideGeofence,
    isSelectingLocationMode,
    distanceETA.distanceLabel,
    distanceETA.etaLabel,
    themeMode,
  ]);

  // 5. Marcadores en vivo de otros participantes en la sala (solo quienes tienen GPS real válido)
  useEffect(() => {
    if (!mapInstanceRef.current) return;
    const map = mapInstanceRef.current;
    const isLight = themeMode === 'light';
    const cardBg = isLight ? '#FFFFFF' : '#131C2D';
    const badgeBg = isLight ? '#0F172A' : '#0B111E';
    const arrivedColor = isLight ? '#4D7C0F' : '#BEF264';
    const enRouteColor = isLight ? '#0F172A' : '#F8FAFC';
    const popupBodyColor = isLight ? '#334155' : '#E2E8F0';
    const popupPulseColor = isLight ? '#366B00' : '#BEF264';

    const activeOthers = livePlanId
      ? liveParticipants.filter((p) => p.uid !== authUser?.uid && hasValidParticipantCoords(p))
      : [];
    const activeIds = new Set(activeOthers.map((p) => p.uid));

    // Limpiar marcadores de participantes que salieron, perdieron GPS o de salas previas
    Object.keys(otherMarkersRef.current).forEach((uid) => {
      if (!activeIds.has(uid)) {
        map.removeLayer(otherMarkersRef.current[uid]);
        delete otherMarkersRef.current[uid];
      }
    });

    activeOthers.forEach((p) => {
      const pLat = p.lat as number;
      const pLng = p.lng as number;
      const realDist = calculateHaversineDistanceMeters(pLat, pLng, targetCoords[0], targetCoords[1]);
      const arrived = isAtPoint(p, targetCoords);
      const safeName = escapeHtml(p.name);
      const safeAvatar = escapeHtml(p.avatar || '⚡');
      const safePulse = p.quickPulse ? escapeHtml(p.quickPulse) : '';
      const distInfo = formatDistanceETA(realDist);
      const borderColor = arrived ? arrivedColor : enRouteColor;
      const labelColor = arrived ? '#BEF264' : '#F8FAFC';
      const statusLine = arrived
        ? '📍 En el punto (Check-in ✅)'
        : `🚀 A ${escapeHtml(distInfo.distanceLabel)} (${escapeHtml(distInfo.etaLabel)})`;

      const iconHtml = `
        <div style="display:flex; flex-direction:column; align-items:center; transform: translateY(-4px);">
          <div style="background:${cardBg}; border:2px solid ${borderColor}; border-radius:50%; width:36px; height:36px; display:flex; align-items:center; justify-content:center; font-size:17px; box-shadow:0 4px 14px rgba(3,7,18,0.42);">
            ${safeAvatar}
          </div>
          <span style="margin-top:2px; background:${badgeBg}; color:${labelColor}; border:1px solid rgba(148,163,184,0.3); padding:1px 6px; border-radius:8px; font-size:10px; font-weight:800; white-space:nowrap;">
            ${safeName}
          </span>
        </div>
      `;

      const popupHtml = `
        <div style="text-align:center; padding:3px; min-width:130px;">
          <b style="color:${borderColor}; font-size:13px;">${safeAvatar} ${safeName}${
        p.role === 'host' ? ' (Host)' : ''
      }</b>
          <p style="color:${popupBodyColor}; font-size:11px; margin-top:3px;">${statusLine}</p>
          ${
            safePulse
              ? `<p style="color:${popupPulseColor}; font-size:11px; font-weight:700; margin-top:3px;">⚡ ${safePulse}</p>`
              : ''
          }
        </div>
      `;

      const existingMarker = otherMarkersRef.current[p.uid];
      if (!existingMarker) {
        const icon = L.divIcon({
          className: 'custom-participant-marker',
          html: iconHtml,
          iconSize: [70, 56],
          iconAnchor: [35, 28],
        });
        otherMarkersRef.current[p.uid] = L.marker([pLat, pLng], { icon })
          .addTo(map)
          .bindPopup(popupHtml);
      } else {
        existingMarker.setLatLng([pLat, pLng]);
        existingMarker.setIcon(
          L.divIcon({
            className: 'custom-participant-marker',
            html: iconHtml,
            iconSize: [70, 56],
            iconAnchor: [35, 28],
          })
        );
        existingMarker.setPopupContent(popupHtml);
      }
    });
  }, [liveParticipants, authUser, livePlanId, targetCoords, themeMode]);

  // Motor de Mira Fija Central (estilo Uber/InDrive) y toque para centrar
  useEffect(() => {
    if (!mapInstanceRef.current || !isSelectingLocationMode) return;
    const map = mapInstanceRef.current;

    const handleMoveStart = () => {
      setIsMapPanning(true);
    };

    const handleMove = () => {
      const center = map.getCenter();
      if (geofenceCircleRef.current) {
        geofenceCircleRef.current.setLatLng(center);
      }
    };

    const handleMoveEnd = () => {
      setIsMapPanning(false);
      const center = map.getCenter();
      if (isProgrammaticFlyRef.current) {
        isProgrammaticFlyRef.current = false;
      } else {
        hasManuallyPickedLocationRef.current = true;
        setSelectedPlaceLabel(null);
      }
      setTargetCoords([center.lat, center.lng]);
    };

    const handleMapClick = (e: L.LeafletMouseEvent) => {
      hasManuallyPickedLocationRef.current = true;
      setSelectedPlaceLabel(null);
      map.panTo(e.latlng, { animate: true });
    };

    map.on('movestart', handleMoveStart);
    map.on('move', handleMove);
    map.on('moveend', handleMoveEnd);
    map.on('click', handleMapClick);

    return () => {
      map.off('movestart', handleMoveStart);
      map.off('move', handleMove);
      map.off('moveend', handleMoveEnd);
      map.off('click', handleMapClick);
    };
  }, [isSelectingLocationMode]);

  // Geocodificación inversa legible para "Punto de Encuentro"
  useEffect(() => {
    if (selectedPlaceLabel) {
      setReversePlaceLabel(selectedPlaceLabel);
      return;
    }
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      const label = await reverseGeocode(targetCoords[0], targetCoords[1], controller.signal);
      if (!controller.signal.aborted) {
        setReversePlaceLabel(label);
      }
    }, 350);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [targetCoords, selectedPlaceLabel]);

  // Buscador de lugares con debounce (350ms)
  useEffect(() => {
    if (!isSelectingLocationMode) return;
    const trimmed = placeQuery.trim();
    if (trimmed.length < 2) {
      setPlaceResults([]);
      setSearchingPlaces(false);
      return;
    }

    const controller = new AbortController();
    setSearchingPlaces(true);
    const timer = window.setTimeout(async () => {
      const results = await searchPlaces(trimmed, userCoords ?? undefined, controller.signal);
      if (!controller.signal.aborted) {
        setPlaceResults(results);
        setSearchingPlaces(false);
      }
    }, 350);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [placeQuery, isSelectingLocationMode, userCoords]);

  const selectSearchResult = (place: PlaceSearchResult) => {
    isProgrammaticFlyRef.current = true;
    hasManuallyPickedLocationRef.current = true;
    setSelectedPlaceLabel(place.name);
    setTargetCoords([place.lat, place.lng]);
    setPlaceResults([]);
    setPlaceQuery('');
    const updatedRecents = saveRecentPlace(place);
    setRecentPlaces(updatedRecents);

    if (mapInstanceRef.current) {
      mapInstanceRef.current.flyTo([place.lat, place.lng], 16, { duration: 0.85 });
    }
    showToast(`📍 ${place.name}`);
  };

  const handleZoomIn = () => {
    mapInstanceRef.current?.zoomIn();
  };

  const handleZoomOut = () => {
    mapInstanceRef.current?.zoomOut();
  };

  const handleCenterMapOnMyGps = () => {
    const flyToCoords = (coords: [number, number]) => {
      if (isSelectingLocationMode) {
        isProgrammaticFlyRef.current = true;
        hasManuallyPickedLocationRef.current = false;
        setSelectedPlaceLabel('Mi ubicación GPS');
        setTargetCoords(coords);
      }
      mapInstanceRef.current?.flyTo(coords, 16, { duration: 0.7 });
      showToast('Centrado en tu ubicación 🎯');
    };

    if (typeof navigator !== 'undefined' && 'geolocation' in navigator) {
      navigator.geolocation.getCurrentPosition(
        (pos) => {
          const accepted = applyGeoPosition(pos, true);
          if (accepted) {
            flyToCoords([pos.coords.latitude, pos.coords.longitude]);
          } else {
            showToast('Calibrando precisión GPS (lectura > 100m ignorada)...');
          }
        },
        (err) => {
          if (err.code === err.PERMISSION_DENIED) {
            clearLocalGpsSignal('denied');
            showToast('Activa el permiso de Ubicación para centrar en tu GPS');
          } else if (err.code === err.POSITION_UNAVAILABLE) {
            clearLocalGpsSignal('unavailable');
            showToast('Señal GPS no disponible en este dispositivo');
          } else if (hasReliableGpsFix && userCoords) {
            flyToCoords(userCoords);
          } else {
            clearLocalGpsSignal('searching');
            showToast('Esperando señal GPS de alta precisión...');
          }
        },
        STRICT_GEO_OPTIONS
      );
    } else if (hasReliableGpsFix && userCoords) {
      flyToCoords(userCoords);
    } else {
      clearLocalGpsSignal('unavailable');
      showToast('Geolocalización no disponible en este dispositivo');
    }
  };

  const switchView = (viewId: string) => {
    setCurrentView(viewId);
    if (viewId === 'view-map') {
      setTimeout(() => {
        if (mapInstanceRef.current) {
          mapInstanceRef.current.invalidateSize();
        }
      }, 300);
    }
  };

  const completeOnboarding = () => {
    localStorage.setItem('planealo_onboarding_seen', 'true');
    switchView('view-map');
  };

  const signInAndContinueOnboarding = async () => {
    await handleGoogleLogin();
    localStorage.setItem('planealo_onboarding_seen', 'true');
    switchView('view-map');
  };

  const goToCreatePlan = () => {
    const anchor = gpsStatus === 'ready' && userCoords ? userCoords : DEFAULT_MEETING_POINT;
    setAllyAnchorCoords(anchor);
    if (!hasManuallyPickedLocationRef.current && gpsStatus === 'ready' && userCoords) {
      setTargetCoords(userCoords);
    }
    setIsAliasEditorOpen(false);
    switchView('view-create');
  };

  const goToMemory = () => {
    switchView('view-memory');
  };

  const selectVibe = (vibeName: string, emoji: string) => {
    setSelectedVibeText(`${emoji} ${vibeName}`);
  };

  const handleSelectLocationMode = (mode: LocationMode) => {
    setLocationMode(mode);
    if (mode === 'free') {
      setSelectedAllyId(null);
      if (selectedPlaceLabel && ALLY_VENUES.some((v) => v.name === selectedPlaceLabel)) {
        setSelectedPlaceLabel(null);
      }
    } else if (selectedAllyVenue) {
      const coords = getAllyVenueCoords(selectedAllyVenue, allyAnchorCoords);
      hasManuallyPickedLocationRef.current = true;
      setTargetCoords(coords);
      setSelectedPlaceLabel(selectedAllyVenue.name);
    }
  };

  const selectAllyVenue = (venue: AllyVenue) => {
    setLocationMode('ally');
    setSelectedAllyId(venue.id);
    hasManuallyPickedLocationRef.current = true;
    const coords = getAllyVenueCoords(venue, allyAnchorCoords);
    setTargetCoords(coords);
    setSelectedPlaceLabel(venue.name);
    showToast(`${venue.emoji} ${venue.name} seleccionado`);
  };

  const startPickingLocationOnMap = () => {
    savedTargetBeforePickRef.current = [targetCoords[0], targetCoords[1]];
    setPlaceQuery('');
    setPlaceResults([]);
    setRecentPlaces(getRecentPlaces());
    setIsSelectingLocationMode(true);
    switchView('view-map');
    if (mapInstanceRef.current) {
      setTimeout(() => {
        mapInstanceRef.current?.invalidateSize();
        const currentZoom = mapInstanceRef.current?.getZoom() ?? 15;
        mapInstanceRef.current?.setView(targetCoords, Math.min(currentZoom, 15), {
          animate: true,
        });
      }, 220);
    }
  };

  const confirmLocationSelection = () => {
    let finalCoords = targetCoords;
    if (mapInstanceRef.current) {
      const center = mapInstanceRef.current.getCenter();
      finalCoords = [center.lat, center.lng];
      setTargetCoords(finalCoords);
    }
    hasManuallyPickedLocationRef.current = true;
    const placeToSave: PlaceSearchResult = {
      id: `picked_${finalCoords[0].toFixed(4)}_${finalCoords[1].toFixed(4)}`,
      name:
        selectedPlaceLabel ||
        reversePlaceLabel ||
        `Punto (${finalCoords[0].toFixed(3)}, ${finalCoords[1].toFixed(3)})`,
      subtitle: `${finalCoords[0].toFixed(4)}, ${finalCoords[1].toFixed(4)}`,
      lat: finalCoords[0],
      lng: finalCoords[1],
    };
    setRecentPlaces(saveRecentPlace(placeToSave));
    setIsSelectingLocationMode(false);
    setPlaceQuery('');
    setPlaceResults([]);
    switchView('view-create');
  };

  const cancelLocationSelection = () => {
    if (savedTargetBeforePickRef.current) {
      setTargetCoords(savedTargetBeforePickRef.current);
      mapInstanceRef.current?.setView(savedTargetBeforePickRef.current, 16, { animate: false });
    }
    setIsSelectingLocationMode(false);
    setPlaceQuery('');
    setPlaceResults([]);
    switchView('view-create');
  };

  // ========================================
  // CREACIÓN DE SALA EN VIVO (HOST)
  // ========================================
  const generateInvite = async () => {
    if (creatingPlan) return;
    setRoomError(null);
    unlockAudioContext();
    void requestFriendlyNotificationPermission();

    if (locationMode === 'ally' && !selectedAllyVenue) {
      showToast('Elige un local aliado para activar el reto 🔥');
      return;
    }

    const activeVenue = locationMode === 'ally' ? selectedAllyVenue : null;
    const planMode: LocationMode = activeVenue ? 'ally' : 'free';
    const title = planTitle.trim() || (activeVenue ? `Reto en ${activeVenue.name}` : 'Plan en grupo');
    const exactScheduledTime = computeExactPlanTimeLabel(whenOption, customTime, new Date());

    const activateLocalAllyPrototype = () => {
      const localPlanData: PlanData = {
        title,
        vibe: selectedVibeText,
        when: exactScheduledTime,
        mode: planMode,
        allyId: activeVenue?.id,
        lat: targetCoords[0],
        lng: targetCoords[1],
      };
      try {
        localStorage.setItem('planealo_active_plan', JSON.stringify(localPlanData));
      } catch {
        // safe fallback
      }
      setActivePlan(localPlanData);
      setActiveAllyId(activeVenue?.id || null);
      setConfirmingRedeem(false);
      hasCelebratedChallengeRef.current = false;
      setSharedWhenLabel(exactScheduledTime);
      setIsGuestMode(false);
      setInviteSubtitle(`Vibe: ${selectedVibeText} · 🕒 ${exactScheduledTime} · ${title}`);
      setPostalTitle(activeVenue ? `${activeVenue.name} · ${title}` : title);

      const origin =
        (typeof window !== 'undefined' && window.location.origin) || 'https://planealo-aqui.netlify.app';
      const lat = targetCoords[0].toFixed(5);
      const lng = targetCoords[1].toFixed(5);
      const allyQuery = activeVenue ? `&ally=${encodeURIComponent(activeVenue.id)}` : '';
      setInviteUrl(
        `${origin}/?t=${encodeURIComponent(title)}&v=${encodeURIComponent(
          selectedVibeText
        )}&w=${encodeURIComponent(exactScheduledTime)}${allyQuery}&lat=${lat}&lng=${lng}`
      );
      setAuthError(null);
      setRoomError(null);
      showToast(`Reto activado en ${activeVenue?.name} 🔥`);
      switchView('view-map');
      mapInstanceRef.current?.panTo(targetCoords, { animate: true });
    };

    let activeUser = auth.currentUser;
    if (!activeUser) {
      try {
        sessionStorage.setItem(
          'planealo_pending_create_draft',
          JSON.stringify({
            title: planTitle,
            vibe: selectedVibeText,
            whenOption,
            customTime,
            locationMode,
            selectedAllyId,
            lat: targetCoords[0],
            lng: targetCoords[1],
            placeLabel: selectedPlaceLabel,
            manualLocation: hasManuallyPickedLocationRef.current,
          })
        );
      } catch {
        // safe fallback
      }
      activeUser = await handleGoogleLogin();
      if (!activeUser) {
        if (activeVenue && lastAuthErrorRef.current) {
          activateLocalAllyPrototype();
        }
        return;
      }
      try {
        sessionStorage.removeItem('planealo_pending_create_draft');
      } catch {
        // safe fallback
      }
    }

    const hostAlias =
      userAlias.trim() ||
      activeUser.displayName?.split(' ')[0] ||
      'Anfitrión';
    if (!userAlias.trim()) {
      updateUserAlias(hostAlias);
    }

    const newPlanId = generateSafePlanId();
    const confirmedTime = computeExactPlanTimeLabel(whenOption, customTime, new Date());
    const planData: PlanData = {
      title,
      vibe: selectedVibeText,
      when: confirmedTime,
      mode: planMode,
      allyId: activeVenue?.id,
      lat: targetCoords[0],
      lng: targetCoords[1],
    };

    setCreatingPlan(true);
    try {
      await createLivePlanRoom({
        planId: newPlanId,
        title,
        vibe: selectedVibeText,
        scheduledTime: confirmedTime,
        mode: planMode,
        allyId: activeVenue?.id ?? null,
        targetLat: targetCoords[0],
        targetLng: targetCoords[1],
        hostUid: activeUser.uid,
        hostName: hostAlias,
        hostAvatar: userAvatar || '⚡',
        hostLat: null,
        hostLng: null,
        distanceMeters: null,
        etaLabel: 'Esperando señal GPS...',
        isInside: false,
      });

      hasFreshWatchFixRef.current = false;
      lastSyncedCoordsRef.current = null;
      lastTelemetrySyncAtRef.current = 0;
      refreshCurrentGps(false);

      try {
        localStorage.setItem('planealo_active_plan', JSON.stringify(planData));
        localStorage.setItem('planealo_active_plan_id', newPlanId);
      } catch {
        // safe fallback
      }

      setActivePlan(planData);
      setActiveAllyId(activeVenue?.id || null);
      setConfirmingRedeem(false);
      hasCelebratedChallengeRef.current = false;
      setSharedWhenLabel(confirmedTime);
      setLivePlanId(newPlanId);
      setIsGuestMode(false);
      setInviteSubtitle(`Vibe: ${selectedVibeText} · 🕒 ${confirmedTime} · ${title}`);
      setPostalTitle(activeVenue ? `${activeVenue.name} · ${title}` : title);

      setInviteUrl(buildShortRoomUrl(newPlanId));

      showToast(activeVenue ? `Reto activado en ${activeVenue.name} 🔥` : 'Sala en vivo creada ⚡');
      switchView('view-invite');
    } catch {
      if (activeVenue) {
        activateLocalAllyPrototype();
      } else {
        setRoomError('Error al crear la sala en vivo. Verifica tu conexión e inténtalo de nuevo.');
      }
    } finally {
      setCreatingPlan(false);
    }
  };

  const openActivePlan = () => {
    if (livePlan) {
      const whenText = livePlan.scheduledTime || sharedWhenLabel || activePlan?.when || null;
      const allyText = activeAllyVenue ? ` · ${activeAllyVenue.emoji} ${activeAllyVenue.name}` : '';
      setInviteSubtitle(
        `Vibe: ${livePlan.vibe}${whenText ? ` · 🕒 ${whenText}` : ''}${allyText} · ${livePlan.title}`
      );
      setPostalTitle(livePlan.title);
      setInviteUrl(buildShortRoomUrl(livePlan.id));
    } else if (activePlan) {
      const whenText = activePlan.when || null;
      setInviteSubtitle(
        `Vibe: ${activePlan.vibe}${whenText ? ` · 🕒 ${whenText}` : ''} · ${activePlan.title}`
      );
      setPostalTitle(activePlan.title);
      if (livePlanId) {
        setInviteUrl(buildShortRoomUrl(livePlanId));
      } else {
        const origin =
          (typeof window !== 'undefined' && window.location.origin) ||
          'https://planealo-aqui.netlify.app';
        const lat = (activePlan.lat ?? targetCoords[0]).toFixed(5);
        const lng = (activePlan.lng ?? targetCoords[1]).toFixed(5);
        const whenQuery = whenText ? `&w=${encodeURIComponent(whenText)}` : '';
        const allyQuery = activePlan.allyId ? `&ally=${encodeURIComponent(activePlan.allyId)}` : '';
        setInviteUrl(
          `${origin}/?t=${encodeURIComponent(activePlan.title)}&v=${encodeURIComponent(
            activePlan.vibe
          )}${whenQuery}${allyQuery}&lat=${lat}&lng=${lng}`
        );
      }
    }
    setIsGuestMode(!isHostOfCurrentPlan);
    switchView('view-invite');
  };

  const loadSharedPlan = (planId: string) => {
    try {
      const savedData = localStorage.getItem(planId);
      if (savedData) {
        const plan: PlanData = JSON.parse(savedData);
        setInviteSubtitle(`Vibe: ${plan.vibe} · ${plan.title}`);
        setPostalTitle(plan.title);
        setPlanTitle(plan.title);
        setSelectedVibeText(plan.vibe);
      } else {
        setInviteSubtitle('Vibe: ☕ Chill · Café en grupo');
      }
    } catch {
      setInviteSubtitle('Vibe: ☕ Chill · Café en grupo');
    }
    const currentDomain =
      (typeof window !== 'undefined' && window.location.host) || 'planealo-aqui.netlify.app';
    setInviteUrl(`https://${currentDomain}/?plan=${planId}`);
  };

  // ========================================
  // UNIRSE COMO INVITADO & PULSOS RÁPIDOS
  // ========================================
  const joinAsGuest = async () => {
    if (joiningRoom) return;
    setRoomError(null);
    unlockAudioContext();
    void requestFriendlyNotificationPermission();

    if (!livePlanId) {
      setGuestJoined(true);
      confetti({
        particleCount: 60,
        spread: 60,
        origin: { y: 0.7 },
        colors: ['#BEF264', '#A9E34B', '#FFFFFF', '#131C2D'],
      });
      return;
    }

    let activeUser = auth.currentUser;
    if (!activeUser) {
      activeUser = await handleGoogleLogin();
      if (!activeUser) return;
    }

    const cleanAlias =
      userAlias.trim() ||
      activeUser.displayName?.split(' ')[0] ||
      'Invitado';
    if (!userAlias.trim()) {
      updateUserAlias(cleanAlias);
    }

    setJoiningRoom(true);
    try {
      await joinOrUpdateGuestInRoom({
        planId: livePlanId,
        uid: activeUser.uid,
        name: cleanAlias,
        avatar: userAvatar || '🏃',
      });

      setGuestJoined(true);
      hasFreshWatchFixRef.current = false;
      lastSyncedCoordsRef.current = null;
      lastTelemetrySyncAtRef.current = 0;
      refreshCurrentGps(false);

      confetti({
        particleCount: 60,
        spread: 60,
        origin: { y: 0.7 },
        colors: ['#BEF264', '#A9E34B', '#FFFFFF', '#131C2D'],
      });
      showToast('¡Conectado en vivo al plan! 🚀');
    } catch {
      setRoomError('No pudimos unirte a esta sala. Verifica si el encuentro sigue activo.');
    } finally {
      setJoiningRoom(false);
    }
  };

  const handleQuickPulse = async (pulse: string) => {
    if (!authUser || !livePlanId || !hasJoinedCurrentRoom || livePlan?.status !== 'active') return;
    if (sendingPulse) return;

    setSendingPulse(true);
    try {
      await sendQuickPulse({
        planId: livePlanId,
        uid: authUser.uid,
        name: resolvedAlias,
        avatar: userAvatar || '⚡',
        quickPulse: pulse,
      });
      showToast(`Pulso enviado: ${pulse}`);
      if (pulse.includes('Llegué')) {
        refreshCurrentGps(false);
      }
    } catch {
      setRoomError('No se pudo enviar el pulso rápido.');
    } finally {
      setSendingPulse(false);
    }
  };

  const sharePlanTitle = (
    livePlan?.title ||
    planTitle ||
    activePlan?.title ||
    'Plan en grupo'
  ).trim();
  const sharePlanVibe = (
    livePlan?.vibe ||
    selectedVibeText ||
    activePlan?.vibe ||
    '☕ Chill'
  ).trim();
  const sharePlanTime = (
    livePlan?.scheduledTime ||
    sharedWhenLabel ||
    activePlan?.when ||
    computeExactPlanTimeLabel(whenOption, customTime)
  ).trim();

  const shareInviteText = useMemo(
    () =>
      [
        '⚡ *Planealo Aquí*',
        `📍 Plan: *${sharePlanTitle}* (${sharePlanVibe})`,
        `🕒 Hora: *${sharePlanTime}*`,
        '👇 Únete al radar en vivo aquí:',
        inviteUrl,
      ].join('\n'),
    [sharePlanTitle, sharePlanVibe, sharePlanTime, inviteUrl]
  );

  const supportsNativeShare =
    typeof navigator !== 'undefined' && typeof navigator.share === 'function';

  const copyInviteLink = () => {
    navigator.clipboard
      .writeText(shareInviteText)
      .then(() => {
        showToast('¡Invitación y enlace copiados! 📋⚡');
      })
      .catch(() => {
        showToast('Copia el enlace manualmente arriba');
      });
  };

  const handleNativeShare = async () => {
    if (!supportsNativeShare) {
      copyInviteLink();
      return;
    }
    try {
      await navigator.share({
        title: `Planealo Aquí · ${sharePlanTitle}`,
        text: shareInviteText,
      });
    } catch (err: unknown) {
      if ((err as { name?: string })?.name !== 'AbortError') {
        copyInviteLink();
      }
    }
  };

  const whatsappShareHref = `https://api.whatsapp.com/send?text=${encodeURIComponent(
    shareInviteText
  )}`;

  const finishPlanAndCapture = async () => {
    if (finishingPlan) return;
    setFinishingPlan(true);

    try {
      if (livePlanId && livePlan?.status === 'active' && isHostOfCurrentPlan) {
        await finishLivePlan(livePlanId);
      }
      try {
        localStorage.removeItem('planealo_active_plan');
        localStorage.removeItem('planealo_active_plan_id');
      } catch {
        // safe fallback
      }
      setActivePlan(null);
      switchView('view-memory');
    } catch {
      setRoomError('No se pudo finalizar el encuentro. Intenta de nuevo.');
    } finally {
      setFinishingPlan(false);
    }
  };

  // ========================================
  // RECUERDO / POSTAL COLECTIVA
  // ========================================
  const handleImageUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      const reader = new FileReader();
      reader.onload = (ev) => {
        if (ev.target?.result) {
          setUploadedPhoto(ev.target.result as string);
        }
      };
      reader.readAsDataURL(file);
    }
  };

  const setMemoryStyle = (style: 'postal' | 'collage' | 'meme') => {
    setCurrentStyle(style);
  };

  const getMemoryQuote = () => {
    if (currentStyle === 'postal') {
      return '“Un espacio libre de ruido para conectar de verdad.”';
    } else if (currentStyle === 'collage') {
      return '📸 Colección de momentos épicos en grupo.';
    } else {
      return '🤪 Misión cumplida: Sobrevivimos al plan sin perdernos.';
    }
  };

  const formattedTodayDate = useMemo(() => {
    try {
      return new Date().toLocaleDateString('es-ES', {
        day: 'numeric',
        month: 'long',
        year: 'numeric',
      });
    } catch {
      return 'Hoy';
    }
  }, []);

  const memoryAttendees = useMemo(() => {
    if (liveParticipants.length > 0) {
      return liveParticipants.map((p) => ({
        name: p.name,
        role: p.role === 'host' ? 'Host' : undefined,
        avatar: p.avatar || '👤',
      }));
    }
    return [{ name: resolvedAlias || 'Tú', role: 'Host', avatar: userAvatar || '⚡' }];
  }, [liveParticipants, resolvedAlias, userAvatar]);

  const arrivedCount = useMemo(
    () =>
      liveParticipants.filter((p) => isParticipantArrivedInTarget(p, targetCoords)).length,
    [liveParticipants, targetCoords]
  );

  // ========================================
  // RETO DE LOCALES ALIADOS & PASE PARA MESERO
  // ========================================
  const allyRequiredCount = activeAllyVenue?.requiredCount ?? 4;
  const realArrivedInZone = livePlanId ? arrivedCount : isInsideGeofence ? 1 : 0;
  const challengeArrivedCount = activeAllyVenue
    ? Math.min(allyRequiredCount, realArrivedInZone)
    : 0;
  const isChallengeUnlocked = Boolean(
    activeAllyVenue && challengeArrivedCount >= allyRequiredCount
  );

  useEffect(() => {
    if (!isChallengeUnlocked) {
      hasCelebratedChallengeRef.current = false;
      setConfirmingRedeem(false);
      return;
    }

    if (!hasCelebratedChallengeRef.current) {
      hasCelebratedChallengeRef.current = true;
      confetti({
        particleCount: 75,
        spread: 75,
        origin: { y: 0.35 },
        colors: ['#00E676', '#CCFF00', '#FFFFFF'],
      });
      if (typeof navigator !== 'undefined' && 'vibrate' in navigator) {
        try {
          navigator.vibrate([90, 40, 120]);
        } catch {
          // safe fallback
        }
      }
      showToast(`🔥 ¡Reto desbloqueado en ${activeAllyVenue?.name}! Muestra el pase al mesero`);
    }

    const updateClock = () => {
      setLiveClockText(new Date().toLocaleTimeString('es-ES', { hour12: false }));
    };
    updateClock();
    const timer = window.setInterval(updateClock, 1000);
    return () => window.clearInterval(timer);
  }, [isChallengeUnlocked, activeAllyVenue]);

  const confirmAllyRedeem = async () => {
    if (!activeAllyVenue) return;
    setConfirmingRedeem(false);
    setPostalTitle(`${activeAllyVenue.name} · ${activeAllyVenue.rewardShort}`);
    confetti({
      particleCount: 90,
      spread: 85,
      origin: { y: 0.5 },
      colors: ['#00E676', '#CCFF00', '#FFFFFF'],
    });
    showToast(`✅ Beneficio canjeado en ${activeAllyVenue.name}`);
    setActiveAllyId(null);

    try {
      if (livePlanId && livePlan?.status === 'active' && isHostOfCurrentPlan) {
        await finishLivePlan(livePlanId);
      }
    } catch {
      // continuar hacia el recuerdo incluso sin conexión o en modo vista previa
    }
    try {
      localStorage.removeItem('planealo_active_plan');
      localStorage.removeItem('planealo_active_plan_id');
    } catch {
      // safe fallback
    }
    setActivePlan(null);
    switchView('view-memory');
  };

  const handleSavePostal = async () => {
    try {
      await downloadPostcardAsImage({
        title: postalTitle || planTitle || 'Plan en grupo',
        vibeText: selectedVibeText,
        style: currentStyle,
        quote: getMemoryQuote(),
        uploadedPhotoUrl: uploadedPhoto,
        date: formattedTodayDate,
        location: `${targetCoords[0].toFixed(3)}, ${targetCoords[1].toFixed(3)}`,
        attendees: memoryAttendees,
      });
      showToast('¡Recuerdo descargado como PNG de alta calidad! 💾');
    } catch {
      showToast('No se pudo generar la descarga PNG');
    }
  };

  const shareMemory = async () => {
    try {
      const shared = await sharePostcardAsFile({
        title: postalTitle || planTitle || 'Plan en grupo',
        vibeText: selectedVibeText,
        style: currentStyle,
        quote: getMemoryQuote(),
        uploadedPhotoUrl: uploadedPhoto,
        date: formattedTodayDate,
        location: `${targetCoords[0].toFixed(3)}, ${targetCoords[1].toFixed(3)}`,
        attendees: memoryAttendees,
      });
      if (shared) {
        showToast('¡Recuerdo listo para compartir! 🚀');
      } else {
        showToast('Compartir cancelado o no disponible');
      }
    } catch {
      showToast('No se pudo compartir la postal');
    }
  };

  return (
    <div
      className="min-h-screen flex justify-center items-center overflow-hidden w-full select-none"
      style={{ backgroundColor: 'var(--outer-bg)' }}
    >
      <div id="app">
        {/* ========================================
             VISTA 0: BIENVENIDA
             ======================================== */}
        <div id="view-welcome" className={`view ${currentView === 'view-welcome' ? 'active' : ''}`}>
          <div>
            <div className="welcome-hero-card">
              {!welcomeImgFailed ? (
                <img
                  src={welcomeSocialMeetupImg}
                  alt="Amigos compartiendo en mesa urbana al anochecer"
                  className="welcome-hero-img"
                  referrerPolicy="no-referrer"
                  onError={() => setWelcomeImgFailed(true)}
                />
              ) : (
                <div
                  style={{
                    width: '100%',
                    height: '100%',
                    background: 'linear-gradient(135deg, #131E33 0%, #1D2D49 100%)',
                    display: 'flex',
                    flexDirection: 'column',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: '10px',
                    color: '#F8FAFC',
                  }}
                >
                  <img
                    src="/icon.svg"
                    alt="Planealo Aquí"
                    width={72}
                    height={72}
                    className="rounded-2xl shadow-lg"
                  />
                  <span style={{ fontWeight: 800, fontSize: '1rem' }}>Planealo Aquí</span>
                </div>
              )}
              <div className="hero-gradient-overlay"></div>
              <button
                type="button"
                className="icon-btn-dark"
                onClick={toggleThemeMode}
                title={themeMode === 'dark' ? 'Cambiar a Modo Día' : 'Cambiar a Modo Noche'}
                aria-label={themeMode === 'dark' ? 'Cambiar a Modo Día' : 'Cambiar a Modo Noche'}
                style={{
                  position: 'absolute',
                  top: '14px',
                  right: '14px',
                  zIndex: 2,
                }}
              >
                {themeMode === 'dark' ? '☀️' : '🌙'}
              </button>
            </div>
            <h1 className="welcome-title">Conecta sin ruido, vive el momento.</h1>
            <p className="welcome-subtitle">
              Organiza planes al instante, coordina llegadas en vivo y conserva recuerdos significativos.
            </p>
          </div>

          <div style={{ marginTop: '20px' }}>
            <button className="btn-neon" onClick={completeOnboarding}>
              Comenzar
            </button>
            <p
              style={{
                textAlign: 'center',
                fontSize: '0.85rem',
                color: 'var(--text-gray)',
                marginTop: '12px',
              }}
            >
              ¿Ya tienes cuenta?{' '}
              <span
                style={{ color: 'var(--text-white)', fontWeight: 700, cursor: 'pointer' }}
                onClick={signInAndContinueOnboarding}
              >
                {authBusy ? 'Conectando...' : 'Iniciar sesión con Google'}
              </span>
            </p>
          </div>
        </div>

        {/* ========================================
             VISTA 1: MAPA VIVO
             ======================================== */}
        <div id="view-map" className={`view ${currentView === 'view-map' ? 'active' : ''}`}>
          <div id="map-container" ref={mapContainerRef}></div>

          {/* Mira Fija Central estilo Uber/InDrive al mover en mapa */}
          {isSelectingLocationMode && (
            <div className={`map-center-crosshair ${isMapPanning ? 'panning' : ''}`}>
              <div className="crosshair-pin">
                <div className="crosshair-pin-inner" />
              </div>
              <div className="crosshair-shadow" />
            </div>
          )}

          {/* Controles táctiles rápidos de Zoom y GPS */}
          <div
            className="map-controls-stack"
            style={{ bottom: isSelectingLocationMode ? '32px' : '108px' }}
          >
            <button
              type="button"
              className="map-ctrl-btn"
              onClick={handleZoomIn}
              title="Acercar"
              aria-label="Acercar mapa"
            >
              +
            </button>
            <button
              type="button"
              className="map-ctrl-btn"
              onClick={handleZoomOut}
              title="Alejar"
              aria-label="Alejar mapa"
            >
              −
            </button>
            <button
              type="button"
              className="map-ctrl-btn"
              onClick={handleCenterMapOnMyGps}
              title="Centrar en mi GPS"
              aria-label="Centrar en mi GPS"
            >
              🎯
            </button>
          </div>

          <div className="map-overlay-top">
            <div className="top-row">
              <div className="brand-pill-dark">
                <img
                  src="/icon.svg"
                  alt="Planealo Aquí"
                  width={28}
                  height={28}
                  className="w-7 h-7 rounded-full object-cover shrink-0 border border-[#00E676]/35"
                />
                <span>Planealo Aquí</span>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                <button
                  type="button"
                  className="radar-btn-sim"
                  style={{
                    background: 'var(--glass-bg)',
                    backdropFilter: 'blur(16px)',
                    padding: '9px 12px',
                    borderRadius: '24px',
                    border: authUser
                      ? '1px solid var(--accent-border)'
                      : '1px solid var(--card-border)',
                    color: authUser ? 'var(--accent-ink)' : 'var(--text-white)',
                  }}
                  onClick={() => (authUser ? handleSignOut() : handleGoogleLogin())}
                  disabled={authBusy}
                  title={authUser ? 'Cerrar sesión' : 'Conectar con Google'}
                >
                  {authBusy
                    ? '...'
                    : authUser
                    ? `${userAvatar} ${resolvedAlias}`
                    : '🔐 Conectar'}
                </button>
                <button
                  type="button"
                  className="icon-btn-dark"
                  onClick={toggleThemeMode}
                  title={themeMode === 'dark' ? 'Cambiar a Modo Día' : 'Cambiar a Modo Noche'}
                  aria-label={themeMode === 'dark' ? 'Cambiar a Modo Día' : 'Cambiar a Modo Noche'}
                >
                  {themeMode === 'dark' ? '☀️' : '🌙'}
                </button>
                <button className="icon-btn-dark" onClick={goToMemory} title="Recuerdos">
                  📸
                </button>
              </div>
            </div>

            {/* Banner interactivo de búsqueda y mira central */}
            {isSelectingLocationMode ? (
              <div className="selector-banner">
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <span
                    style={{
                      fontSize: '0.74rem',
                      color: 'var(--accent-ink)',
                      fontWeight: 800,
                      display: 'flex',
                      alignItems: 'center',
                      gap: '6px',
                    }}
                  >
                    <span
                      className="radar-pulse-dot"
                      style={{ backgroundColor: 'var(--accent-ink)', boxShadow: '0 0 8px var(--accent-neon)' }}
                    ></span>
                    BUSCA O DESLIZA EL MAPA
                  </span>
                  <button
                    type="button"
                    onClick={cancelLocationSelection}
                    style={{
                      background: 'none',
                      border: 'none',
                      color: 'var(--text-gray)',
                      fontSize: '0.75rem',
                      fontWeight: 700,
                      cursor: 'pointer',
                    }}
                  >
                    ✕ Cancelar
                  </button>
                </div>

                {/* Buscador instantáneo de lugares, direcciones o enlaces de Maps */}
                <div className="place-search-box">
                  <span style={{ fontSize: '0.9rem' }}>🔍</span>
                  <input
                    type="text"
                    className="place-search-input"
                    placeholder="Buscar lugar, barrio o pegar coords/Maps..."
                    value={placeQuery}
                    onChange={(e) => setPlaceQuery(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && placeResults.length > 0) {
                        e.preventDefault();
                        selectSearchResult(placeResults[0]);
                      }
                    }}
                  />
                  {placeQuery && (
                    <button
                      type="button"
                      onClick={() => {
                        setPlaceQuery('');
                        setPlaceResults([]);
                      }}
                      style={{
                        background: 'none',
                        border: 'none',
                        color: 'var(--text-gray)',
                        fontSize: '0.85rem',
                        cursor: 'pointer',
                      }}
                    >
                      ✕
                    </button>
                  )}
                </div>

                {searchingPlaces && (
                  <span style={{ fontSize: '0.72rem', color: 'var(--text-gray)' }}>
                    Buscando ubicaciones...
                  </span>
                )}

                {!searchingPlaces && placeResults.length > 0 && (
                  <div className="place-results-list">
                    {placeResults.map((place) => (
                      <button
                        key={place.id}
                        type="button"
                        className="place-result-item"
                        onClick={() => selectSearchResult(place)}
                      >
                        <span style={{ fontSize: '0.82rem', fontWeight: 700, color: 'var(--text-white)' }}>
                          📍 {place.name}
                        </span>
                        <span style={{ fontSize: '0.7rem', color: 'var(--text-gray)' }}>
                          {place.subtitle}
                        </span>
                      </button>
                    ))}
                  </div>
                )}

                {!searchingPlaces && placeQuery.trim().length >= 2 && placeResults.length === 0 && (
                  <span style={{ fontSize: '0.72rem', color: 'var(--text-gray)' }}>
                    Sin coincidencias exactas. Usa − para alejar o pega coordenadas.
                  </span>
                )}

                {/* Atajos rápidos de lugares recientes */}
                {placeQuery.trim().length === 0 && recentPlaces.length > 0 && (
                  <div className="recent-places-row">
                    {recentPlaces.map((rp) => (
                      <button
                        key={rp.id}
                        type="button"
                        className="recent-place-btn"
                        onClick={() => selectSearchResult(rp)}
                        title={rp.name}
                      >
                        🕒 {rp.name}
                      </button>
                    ))}
                  </div>
                )}

                <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
                  <span
                    style={{
                      fontSize: '0.72rem',
                      color: selectedPlaceLabel ? 'var(--text-white)' : 'var(--text-gray)',
                      background: 'var(--chip-bg)',
                      padding: '6px 9px',
                      borderRadius: '8px',
                      flex: 1,
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                      fontWeight: selectedPlaceLabel ? 700 : 500,
                    }}
                  >
                    📍{' '}
                    {selectedPlaceLabel ||
                      `${targetCoords[0].toFixed(4)}, ${targetCoords[1].toFixed(4)}`}
                  </span>
                  <button
                    type="button"
                    className="radar-btn-sim"
                    style={{
                      background: 'var(--accent-neon)',
                      color: 'var(--accent-on-neon)',
                      border: 'none',
                      padding: '6px 12px',
                      fontWeight: 800,
                    }}
                    onClick={confirmLocationSelection}
                  >
                    Confirmar Punto ✅
                  </button>
                </div>
              </div>
            ) : (
              <>
                {/* Tarjeta superior fija de Progreso del Reto / Pase de Beneficio Desbloqueado */}
                {activeAllyVenue && livePlan?.status !== 'finished' && (
                  isChallengeUnlocked ? (
                    <div className="unlocked-pass-card" id="ally-unlocked-pass">
                      <div
                        style={{
                          display: 'flex',
                          justifyContent: 'space-between',
                          alignItems: 'center',
                          gap: '8px',
                        }}
                      >
                        <div>
                          <div
                            style={{
                              fontSize: '0.68rem',
                              fontWeight: 900,
                              color: 'var(--accent-emerald-ink)',
                              letterSpacing: '0.06em',
                            }}
                          >
                            PASE DE BENEFICIO DESBLOQUEADO
                          </div>
                          <div
                            style={{
                              fontSize: '0.95rem',
                              fontWeight: 800,
                              color: 'var(--text-white)',
                              marginTop: '1px',
                            }}
                          >
                            {activeAllyVenue.emoji} {activeAllyVenue.name}
                          </div>
                        </div>
                      </div>

                      <div
                        style={{
                          fontSize: '0.78rem',
                          fontWeight: 700,
                          color: 'var(--accent-emerald-text)',
                        }}
                      >
                        🎁 {activeAllyVenue.rewardShort} · {challengeArrivedCount}/{allyRequiredCount} en zona
                      </div>

                      {/* Reloj digital anti-captura + código único del grupo */}
                      <div className="pass-security-strip">
                        <div className="pass-clock-box">
                          <span
                            className="radar-pulse-dot"
                            style={{ backgroundColor: 'var(--accent-emerald)', boxShadow: '0 0 8px var(--accent-emerald)' }}
                          />
                          <span>{liveClockText}</span>
                        </div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                          <span style={{ fontSize: '0.68rem', color: 'var(--text-gray)', fontWeight: 700 }}>
                            CÓDIGO
                          </span>
                          <span className="pass-code-box">{activeAllyVenue.promoCode}</span>
                        </div>
                      </div>

                      {!confirmingRedeem ? (
                        <button
                          type="button"
                          className="pass-redeem-btn"
                          onClick={() => setConfirmingRedeem(true)}
                        >
                          Canjear en Mesa
                        </button>
                      ) : (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                          <span
                            style={{
                              fontSize: '0.72rem',
                              color: 'var(--accent-emerald-text)',
                              fontWeight: 700,
                              textAlign: 'center',
                            }}
                          >
                            El mesero valida y confirma el descuento en mesa:
                          </span>
                          <div style={{ display: 'flex', gap: '8px' }}>
                            <button
                              type="button"
                              className="pass-redeem-btn"
                              style={{ flex: 2 }}
                              onClick={confirmAllyRedeem}
                            >
                              Confirmar Canje ✓
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmingRedeem(false)}
                              style={{
                                flex: 1,
                                background: 'var(--chip-bg)',
                                border: '1px solid var(--card-border)',
                                color: 'var(--text-white)',
                                borderRadius: '12px',
                                fontSize: '0.76rem',
                                fontWeight: 700,
                                cursor: 'pointer',
                              }}
                            >
                              Cancelar
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  ) : (
                    <div className="challenge-progress-card" id="ally-challenge-card">
                      <div
                        style={{
                          display: 'flex',
                          justifyContent: 'space-between',
                          alignItems: 'center',
                          gap: '8px',
                        }}
                      >
                        <div style={{ minWidth: 0 }}>
                          <div
                            style={{
                              fontSize: '0.68rem',
                              fontWeight: 800,
                              color: 'var(--accent-emerald-ink)',
                              letterSpacing: '0.04em',
                            }}
                          >
                            PROGRESO DEL RETO · {activeAllyVenue.emoji} {activeAllyVenue.name}
                          </div>
                          <div
                            style={{
                              fontSize: '0.82rem',
                              fontWeight: 800,
                              color: 'var(--text-white)',
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                              marginTop: '1px',
                            }}
                          >
                            {activeAllyVenue.rewardBadge}
                          </div>
                        </div>
                        {(activePlan || livePlan) && (
                          <button
                            type="button"
                            onClick={openActivePlan}
                            style={{
                              background: 'var(--accent-emerald-soft)',
                              border: '1px solid var(--accent-emerald-border)',
                              color: 'var(--accent-emerald-ink)',
                              borderRadius: '10px',
                              padding: '5px 9px',
                              fontSize: '0.72rem',
                              fontWeight: 800,
                              cursor: 'pointer',
                              whiteSpace: 'nowrap',
                              flexShrink: 0,
                            }}
                          >
                            Sala →
                          </button>
                        )}
                      </div>

                      <div className="challenge-segments-row" aria-label="Progreso del reto">
                        {Array.from({ length: allyRequiredCount }).map((_, idx) => (
                          <div
                            key={idx}
                            className={`challenge-segment ${
                              idx < challengeArrivedCount ? 'filled' : ''
                            }`}
                          />
                        ))}
                      </div>

                      <div
                        style={{
                          display: 'flex',
                          justifyContent: 'space-between',
                          alignItems: 'center',
                          gap: '8px',
                        }}
                      >
                        <span
                          style={{
                            fontSize: '0.73rem',
                            fontWeight: 700,
                            color: 'var(--text-gray)',
                            fontVariantNumeric: 'tabular-nums',
                          }}
                        >
                          <b style={{ color: 'var(--accent-emerald-ink)' }}>
                            {challengeArrivedCount} / {allyRequiredCount}
                          </b>{' '}
                          amigos dentro de la geocerca de 50m
                        </span>
                      </div>
                    </div>
                  )
                )}

                {/* Radar GPS de Geocerca en Tiempo Real */}
                <div className={`radar-pill ${isInsideGeofence ? 'inside' : ''}`}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                    <div
                      className="radar-pulse-dot"
                      style={{
                        backgroundColor:
                          gpsStatus === 'denied' || gpsStatus === 'unavailable'
                            ? 'var(--danger-dot)'
                            : isInsideGeofence
                            ? 'var(--accent-ink)'
                            : 'var(--text-gray)',
                      }}
                    />
                    <div>
                      <span
                        style={{
                          fontWeight: 800,
                          color:
                            gpsStatus === 'denied' || gpsStatus === 'unavailable'
                              ? 'var(--danger-text)'
                              : isInsideGeofence
                              ? 'var(--accent-ink)'
                              : 'var(--text-white)',
                          display: 'block',
                          fontSize: '0.8rem',
                        }}
                      >
                        {gpsStatus === 'denied'
                          ? '⚠️ GPS SIN PERMISO EN NAVEGADOR'
                          : gpsStatus === 'unavailable'
                          ? '⚠️ GPS NO DISPONIBLE'
                          : gpsStatus === 'calibrating'
                          ? 'RADAR GPS: CALIBRANDO PRECISIÓN...'
                          : !hasReliableGpsFix
                          ? 'RADAR GPS: ESPERANDO SEÑAL...'
                          : isInsideGeofence
                          ? '📍 DENTRO DEL PERÍMETRO (≤50m)'
                          : `RADAR GPS: A ${distanceETA.distanceLabel}`}
                      </span>
                      <span style={{ fontSize: '0.7rem', color: 'var(--text-gray)' }}>
                        {gpsStatus === 'denied'
                          ? 'Activa Ubicación para check-in automático'
                          : gpsStatus === 'unavailable'
                          ? 'Tu navegador no reporta geolocalización'
                          : gpsStatus === 'calibrating'
                          ? `Calibrando precisión GPS...${
                              gpsAccuracyMeters ? ` (±${gpsAccuracyMeters}m > 100m)` : ''
                            }`
                          : !hasReliableGpsFix
                          ? 'Obteniendo coordenadas reales · Geocerca 50m'
                          : isInsideGeofence
                          ? '✅ Check-in automático confirmado'
                          : `${distanceETA.etaLabel} · Geocerca 50m${
                              gpsAccuracyMeters ? ` (±${gpsAccuracyMeters}m)` : ''
                            }`}
                      </span>
                    </div>
                  </div>
                </div>
              </>
            )}

            {/* Píldora flotante para supervisar la sala en vivo (cuando no hay tarjeta de Local Aliado activa) */}
            {!isSelectingLocationMode &&
              !activeAllyVenue &&
              (activePlan || livePlan) &&
              livePlan?.status !== 'finished' && (
                <div className="active-plan-pill" id="map-plan-pill" onClick={openActivePlan}>
                  <div>
                    <span
                      style={{
                        fontSize: '0.75rem',
                        color: 'var(--accent-ink)',
                        fontWeight: 800,
                        display: 'block',
                      }}
                    >
                      ⚡ SALA EN VIVO
                    </span>
                    <span
                      style={{ fontSize: '0.9rem', fontWeight: 700, color: 'var(--text-white)' }}
                      id="map-pill-title"
                    >
                      {livePlan?.title || activePlan?.title}
                    </span>
                  </div>
                  <span
                    style={{
                      fontSize: '0.82rem',
                      background: 'var(--accent-soft)',
                      color: 'var(--accent-ink)',
                      padding: '4px 10px',
                      borderRadius: '12px',
                      fontWeight: 800,
                      whiteSpace: 'nowrap',
                    }}
                    id="map-pill-count"
                  >
                    {liveParticipants.length > 0
                      ? `${arrivedCount}/${liveParticipants.length} en punto →`
                      : 'Abrir sala →'}
                  </span>
                </div>
              )}
          </div>

          {!isSelectingLocationMode && (
            <div className="map-overlay-bottom">
              <div className="action-pill-neon" onClick={goToCreatePlan}>
                <span>¿Cuál es el plan hoy?</span>
                <div className="action-arrow-dark">→</div>
              </div>
            </div>
          )}
        </div>

        {/* ========================================
             VISTA 2: CREAR PLAN (MOBILE-FIRST ERGONOMÍA)
             ======================================== */}
        <div
          id="view-create"
          className={`solid-view ${currentView === 'view-create' ? 'active' : ''}`}
        >
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              marginBottom: '6px',
              flexShrink: 0,
            }}
          >
            <h3
              style={{ cursor: 'pointer', fontSize: '0.9rem', color: 'var(--text-gray)' }}
              onClick={() => switchView('view-map')}
            >
              ← Cancelar
            </h3>
            <span style={{ fontWeight: 800, color: 'var(--accent-ink)', fontSize: '0.82rem' }}>
              Sala en Vivo
            </span>
          </div>

          <h1 style={{ fontSize: '1.5rem', marginBottom: '10px', flexShrink: 0 }}>Nuevo Plan</h1>

          <div className="create-scroll-body">
            {/* Nombre del plan */}
            <div>
              <label htmlFor="plan-title" className="create-field-label">
                ¿Qué van a hacer?
              </label>
              <input
                type="text"
                id="plan-title"
                className="input-dark"
                style={{ padding: '12px 14px', fontSize: '0.95rem' }}
                placeholder="Ej. Café en Casco, Birrias, Almuerzo..."
                maxLength={100}
                value={planTitle}
                onChange={(e) => setPlanTitle(e.target.value)}
              />
            </div>

            {/* 1. Selector compacto de Vibe (4 píldoras horizontales) */}
            <div>
              <span className="create-field-label">Vibe del Plan</span>
              <div className="vibe-pills-row">
                {VIBE_OPTIONS.map((v) => {
                  const isSelected = selectedVibeText.includes(v.name);
                  return (
                    <button
                      key={v.name}
                      type="button"
                      className={`vibe-pill-chip ${isSelected ? 'selected' : ''}`}
                      onClick={() => selectVibe(v.name, v.emoji)}
                    >
                      <span>{v.emoji}</span>
                      <span>{v.name}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* 2. Selector rápido "¿Cuándo?" */}
            <div>
              <span className="create-field-label">¿Cuándo?</span>
              <div className="when-pills-row">
                <button
                  type="button"
                  className={`when-pill-chip ${whenOption === 'now' ? 'selected' : ''}`}
                  onClick={() => setWhenOption('now')}
                >
                  Ahora mismo
                </button>
                <button
                  type="button"
                  className={`when-pill-chip ${whenOption === '30m' ? 'selected' : ''}`}
                  onClick={() => setWhenOption('30m')}
                >
                  En 30 min
                </button>
                <button
                  type="button"
                  className={`when-pill-chip ${whenOption === 'custom' ? 'selected' : ''}`}
                  onClick={() => setWhenOption('custom')}
                >
                  Elegir hora
                </button>
              </div>
              {whenOption === 'custom' && (
                <div style={{ marginTop: '8px', display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <input
                    type="time"
                    className="input-dark"
                    style={{ padding: '9px 12px', fontSize: '0.9rem' }}
                    value={customTime}
                    onChange={(e) => setCustomTime(e.target.value)}
                  />
                  <span style={{ fontSize: '0.75rem', color: 'var(--text-gray)', whiteSpace: 'nowrap' }}>
                    Hoy a las {customTime || '--:--'}
                  </span>
                </div>
              )}
            </div>

            {/* 3. Barra colapsada "Tu Alias en el Plan" */}
            {!isAliasEditorOpen ? (
              <div className="alias-compact-bar">
                <div style={{ display: 'flex', alignItems: 'center', gap: '10px', minWidth: 0 }}>
                  <span
                    style={{
                      width: '32px',
                      height: '32px',
                      borderRadius: '10px',
                      background: 'var(--accent-soft)',
                      border: '1px solid var(--accent-border)',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      fontSize: '1.05rem',
                      flexShrink: 0,
                    }}
                  >
                    {userAvatar}
                  </span>
                  <div style={{ minWidth: 0 }}>
                    <div
                      style={{
                        fontSize: '0.86rem',
                        fontWeight: 800,
                        color: 'var(--text-white)',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {resolvedAlias}
                    </div>
                    <div style={{ fontSize: '0.7rem', color: 'var(--text-gray)' }}>
                      {authUser ? '✓ Cuenta conectada' : 'Tu alias en el plan'}
                    </div>
                  </div>
                </div>
                <button
                  type="button"
                  className="alias-toggle-btn"
                  onClick={() => setIsAliasEditorOpen(true)}
                >
                  Cambiar
                </button>
              </div>
            ) : (
              <div
                className="card-dark"
                style={{ marginBottom: 0, padding: '12px 14px', border: '1px solid var(--card-border)' }}
              >
                <div
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    marginBottom: '8px',
                  }}
                >
                  <label style={{ fontSize: '0.8rem', fontWeight: 700, color: 'var(--text-white)' }}>
                    Tu Alias en el Plan
                  </label>
                  <button
                    type="button"
                    className="alias-toggle-btn"
                    onClick={() => setIsAliasEditorOpen(false)}
                  >
                    Listo
                  </button>
                </div>
                <input
                  type="text"
                  className="input-dark"
                  style={{ padding: '10px 12px', fontSize: '0.88rem', marginBottom: '8px' }}
                  placeholder="Ej. Carlos M."
                  maxLength={40}
                  value={userAlias}
                  onChange={(e) => updateUserAlias(e.target.value)}
                />
                <div className="avatar-row">
                  {AVATAR_OPTIONS.map((av) => (
                    <button
                      key={av}
                      type="button"
                      className={`avatar-chip ${userAvatar === av ? 'selected' : ''}`}
                      onClick={() => updateUserAvatar(av)}
                    >
                      {av}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {/* 4. Punto de Encuentro con Selector Segmentado (Punto Libre vs Locales Aliados) */}
            <div
              className="card-dark"
              style={{ marginBottom: 0, padding: '12px 14px', border: '1px solid var(--card-border)' }}
            >
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  gap: '8px',
                  marginBottom: '8px',
                }}
              >
                <span style={{ fontSize: '0.8rem', fontWeight: 700, color: 'var(--text-white)' }}>
                  📍 Punto de Encuentro
                </span>
                <span
                  className={`location-status-badge ${
                    gpsStatus === 'denied' && !hasManuallyPickedLocationRef.current ? 'warn' : ''
                  }`}
                >
                  {locationMode === 'ally' && selectedAllyVenue
                    ? `✓ ${selectedAllyVenue.name}`
                    : hasManuallyPickedLocationRef.current || selectedPlaceLabel
                    ? '✓ Punto ajustado'
                    : gpsStatus === 'ready'
                    ? '✓ GPS fijado'
                    : gpsStatus === 'denied'
                    ? '⚠️ GPS bloqueado'
                    : '⏳ Buscando GPS'}
                </span>
              </div>

              {/* Selector segmentado de 2 opciones */}
              <div className="location-mode-segmented" role="tablist" aria-label="Tipo de punto">
                <button
                  type="button"
                  role="tab"
                  aria-selected={locationMode === 'free'}
                  className={`location-mode-btn ${locationMode === 'free' ? 'active' : ''}`}
                  onClick={() => handleSelectLocationMode('free')}
                >
                  Punto Libre
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={locationMode === 'ally'}
                  className={`location-mode-btn ${locationMode === 'ally' ? 'active' : ''}`}
                  onClick={() => handleSelectLocationMode('ally')}
                >
                  Locales Aliados 🔥
                </button>
              </div>

              {locationMode === 'free' ? (
                <>
                  <div
                    style={{
                      fontSize: '0.9rem',
                      fontWeight: 700,
                      color: 'var(--text-white)',
                      marginBottom: '2px',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {selectedPlaceLabel ||
                      reversePlaceLabel ||
                      (gpsStatus === 'ready' && !hasManuallyPickedLocationRef.current
                        ? 'Ubicación actual detectada'
                        : 'Punto seleccionado en el mapa')}
                  </div>
                  <div style={{ fontSize: '0.72rem', color: 'var(--text-gray)', marginBottom: '10px' }}>
                    {targetCoords[0].toFixed(4)}, {targetCoords[1].toFixed(4)} · Geocerca 50m
                  </div>

                  <button
                    type="button"
                    className="btn-location-action"
                    style={{ width: '100%' }}
                    onClick={startPickingLocationOnMap}
                  >
                    🗺️ Ajustar en el mapa
                  </button>
                </>
              ) : (
                <div className="ally-venues-list">
                  {ALLY_VENUES.map((venue) => {
                    const venueCoords = getAllyVenueCoords(venue, allyAnchorCoords);
                    const distMeters = calculateHaversineDistanceMeters(
                      allyAnchorCoords[0],
                      allyAnchorCoords[1],
                      venueCoords[0],
                      venueCoords[1]
                    );
                    const distLabel = formatDistanceETA(distMeters).distanceLabel;
                    const isSelected = selectedAllyId === venue.id;
                    return (
                      <button
                        key={venue.id}
                        type="button"
                        className={`ally-venue-card ${isSelected ? 'selected' : ''}`}
                        onClick={() => selectAllyVenue(venue)}
                      >
                        <div className="ally-venue-top">
                          <div style={{ minWidth: 0 }}>
                            <div
                              style={{
                                fontSize: '0.86rem',
                                fontWeight: 800,
                                color: 'var(--text-white)',
                                display: 'flex',
                                alignItems: 'center',
                                gap: '6px',
                              }}
                            >
                              <span>{venue.emoji}</span>
                              <span>{venue.name}</span>
                            </div>
                            <div style={{ fontSize: '0.69rem', color: 'var(--text-gray)' }}>
                              {venue.category} · Geocerca 50m
                            </div>
                          </div>
                          <span
                            style={{
                              fontSize: '0.73rem',
                              fontWeight: 800,
                              color: isSelected ? 'var(--accent-emerald-ink)' : 'var(--text-gray)',
                              whiteSpace: 'nowrap',
                              fontVariantNumeric: 'tabular-nums',
                            }}
                          >
                            A {distLabel}
                          </span>
                        </div>
                        <span className="ally-venue-reward">🎁 {venue.rewardBadge}</span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </div>

          {/* 5. Footer fijo con errores (si existen) y CTA siempre visible */}
          <div className="create-sticky-footer">
            {(authError || roomError) && (
              <div
                className="card-dark"
                style={{
                  borderColor: 'rgba(248, 113, 113, 0.45)',
                  background: 'rgba(248, 113, 113, 0.08)',
                  padding: '9px 12px',
                  marginBottom: '8px',
                  textAlign: 'center',
                }}
              >
                <p style={{ color: 'var(--danger-text)', fontSize: '0.76rem', margin: 0 }}>
                  {authError || roomError}
                </p>
                {authError && (
                  <a
                    href={typeof window !== 'undefined' ? window.location.href : '#'}
                    target="_blank"
                    rel="noopener noreferrer"
                    style={{
                      display: 'inline-block',
                      marginTop: '6px',
                      fontSize: '0.74rem',
                      fontWeight: 800,
                      color: 'var(--accent-ink)',
                      textDecoration: 'underline',
                    }}
                  >
                    Abrir en Safari / Chrome fuera de la vista ↗
                  </a>
                )}
              </div>
            )}

            <button
              className="btn-neon"
              style={{
                padding: '14px',
                backgroundColor:
                  locationMode === 'ally' && selectedAllyVenue
                    ? 'var(--accent-emerald)'
                    : 'var(--accent-neon)',
              }}
              onClick={generateInvite}
              disabled={creatingPlan || authBusy}
            >
              {creatingPlan
                ? locationMode === 'ally' && selectedAllyVenue
                  ? 'Activando reto...'
                  : 'Creando sala en vivo...'
                : authBusy
                ? 'Conectando con Google...'
                : locationMode === 'ally' && selectedAllyVenue
                ? 'Activar Reto y Armar Enlace'
                : authUser
                ? 'Armar enlace en vivo ⚡'
                : 'Conectar con Google y armar sala ⚡'}
            </button>
          </div>
        </div>

        {/* ========================================
             VISTA 3: SALA DE INVITACIÓN EN VIVO
             ======================================== */}
        <div
          id="view-invite"
          className={`solid-view ${currentView === 'view-invite' ? 'active' : ''}`}
        >
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              marginBottom: '12px',
            }}
          >
            <h3
              style={{ cursor: 'pointer', fontSize: '0.95rem', color: 'var(--text-gray)' }}
              onClick={() => switchView('view-map')}
            >
              ← Volver al Mapa
            </h3>
            <span className={`live-badge ${livePlan?.status === 'finished' ? 'finished' : ''}`}>
              {livePlan?.status === 'finished'
                ? '🏁 Finalizado'
                : liveParticipants.length > 0
                ? `⚡ En vivo · ${arrivedCount}/${liveParticipants.length} en punto`
                : '⚡ Sala Activa'}
            </span>
          </div>

          <h1>
            {livePlan?.status === 'finished'
              ? '¡Encuentro completado! 🏁'
              : activeAllyVenue
              ? `Reto en ${activeAllyVenue.name} 🔥`
              : '¡Plan listo para rodar! 🔥'}
          </h1>
          <p className="subtitle" id="invite-subtitle" style={{ marginBottom: activeAllyVenue ? '10px' : '20px' }}>
            {inviteSubtitle}
          </p>
          {activeAllyVenue && (
            <div
              className="card-dark"
              style={{
                padding: '10px 14px',
                marginBottom: '12px',
                borderColor: 'var(--accent-emerald-border)',
                background: 'var(--accent-emerald-soft)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '8px',
              }}
            >
              <div style={{ minWidth: 0 }}>
                <div style={{ fontSize: '0.78rem', fontWeight: 800, color: 'var(--accent-emerald-text)' }}>
                  🎁 {activeAllyVenue.rewardBadge}
                </div>
                <div
                  style={{
                    fontSize: '0.7rem',
                    fontWeight: 700,
                    color: 'var(--accent-emerald-ink)',
                    marginTop: '2px',
                    fontVariantNumeric: 'tabular-nums',
                  }}
                >
                  {challengeArrivedCount}/{allyRequiredCount} en zona de 50m
                </div>
              </div>
              <button
                type="button"
                onClick={() => switchView('view-map')}
                style={{
                  background: 'var(--accent-emerald)',
                  color: '#06110B',
                  border: 'none',
                  borderRadius: '10px',
                  padding: '7px 11px',
                  fontSize: '0.74rem',
                  fontWeight: 800,
                  cursor: 'pointer',
                  whiteSpace: 'nowrap',
                  flexShrink: 0,
                }}
              >
                Ver Radar 🎯
              </button>
            </div>
          )}

          {(authError || roomError) && (
            <div
              className="card-dark"
              style={{
                borderColor: 'rgba(248, 113, 113, 0.45)',
                background: 'rgba(248, 113, 113, 0.08)',
                padding: '12px 16px',
              }}
            >
              <p style={{ color: 'var(--danger-text)', fontSize: '0.82rem', margin: 0 }}>
                {authError || roomError}
              </p>
              {authError && (
                <a
                  href={typeof window !== 'undefined' ? window.location.href : '#'}
                  target="_blank"
                  rel="noopener noreferrer"
                  style={{
                    display: 'inline-block',
                    marginTop: '8px',
                    fontSize: '0.78rem',
                    fontWeight: 800,
                    color: 'var(--accent-ink)',
                    textDecoration: 'underline',
                  }}
                >
                  Abrir en Safari / Chrome ↗
                </a>
              )}
            </div>
          )}

          {/* Bloque de Compartir Enlace */}
          <div
            className="card-dark"
            style={{ textAlign: 'center', border: '2px dashed var(--accent-border)', padding: '16px' }}
          >
            <p style={{ fontSize: '0.8rem', color: 'var(--text-gray)', marginBottom: '6px' }}>
              Enlace en tiempo real para compartir
            </p>
            <h3
              id="invite-url-text"
              style={{
                color: 'var(--accent-ink)',
                marginBottom: '12px',
                fontSize: '0.92rem',
                wordBreak: 'break-all',
              }}
            >
              {inviteUrl.replace(/^https?:\/\//, '')}
            </h3>

            {supportsNativeShare && (
              <button
                type="button"
                className="btn-neon"
                style={{ padding: '12px', fontSize: '0.92rem', marginBottom: '8px', marginTop: 0 }}
                onClick={handleNativeShare}
              >
                Compartir Invitación 🚀
              </button>
            )}

            <div style={{ display: 'flex', gap: '8px' }}>
              <button
                type="button"
                className="input-dark"
                style={{
                  padding: '10px',
                  fontSize: '0.85rem',
                  textAlign: 'center',
                  cursor: 'pointer',
                  background: 'var(--surface-subtle)',
                  fontWeight: 700,
                }}
                onClick={copyInviteLink}
              >
                Copiar Enlace
              </button>
              <a
                className="btn-whatsapp"
                style={{ padding: '10px', fontSize: '0.85rem' }}
                href={whatsappShareHref}
                target="_blank"
                rel="noopener noreferrer"
              >
                WhatsApp
              </a>
            </div>
          </div>

          {/* Paso 1 para invitado no conectado: Login rápido con Google */}
          {!authUser && (
            <div
              className="card-dark"
              style={{ borderColor: 'var(--accent-border)', padding: '16px' }}
            >
              <h4 style={{ fontSize: '0.95rem', marginBottom: '6px', color: 'var(--text-white)' }}>
                Conéctate para entrar en vivo ⚡
              </h4>
              <p style={{ fontSize: '0.8rem', color: 'var(--text-gray)', marginBottom: '12px' }}>
                Inicia sesión con Google en 1 toque para ver al grupo en el mapa, enviar pulsos y
                marcar tu llegada.
              </p>
              <button
                className="btn-neon"
                style={{ padding: '13px', fontSize: '0.95rem' }}
                onClick={handleGoogleLogin}
                disabled={authBusy}
              >
                {authBusy ? 'Conectando...' : 'Conectar con Google ⚡'}
              </button>
            </div>
          )}

          {/* Paso 2 para invitado autenticado que aún no se une a la sala */}
          {authUser &&
            livePlanId &&
            !hasJoinedCurrentRoom &&
            livePlan?.status !== 'finished' && (
              <div
                className="card-dark"
                style={{ borderColor: 'var(--accent-border)', padding: '16px' }}
              >
                <h4
                  style={{ fontSize: '0.92rem', marginBottom: '8px', color: 'var(--text-white)' }}
                >
                  ¿Cómo quieres aparecer en la sala?
                </h4>
                <input
                  type="text"
                  className="input-dark"
                  style={{ padding: '11px 14px', fontSize: '0.9rem', marginBottom: '10px' }}
                  placeholder="Tu nombre o apodo"
                  maxLength={40}
                  value={userAlias}
                  onChange={(e) => updateUserAlias(e.target.value)}
                />
                <div className="avatar-row" style={{ marginBottom: '12px' }}>
                  {AVATAR_OPTIONS.map((av) => (
                    <button
                      key={av}
                      type="button"
                      className={`avatar-chip ${userAvatar === av ? 'selected' : ''}`}
                      onClick={() => updateUserAvatar(av)}
                    >
                      {av}
                    </button>
                  ))}
                </div>
                <button
                  className="btn-neon"
                  onClick={joinAsGuest}
                  id="join-btn"
                  disabled={joiningRoom}
                  style={{ padding: '13px', fontSize: '0.95rem' }}
                >
                  {joiningRoom ? 'Conectando a sala...' : '¡Voy en camino! 🏃‍♂️'}
                </button>
              </div>
            )}

          {/* Pulsos Tácticos Instantáneos + Estado de GPS en vivo */}
          {authUser &&
            livePlanId &&
            hasJoinedCurrentRoom &&
            livePlan?.status === 'active' && (
              <div className="card-dark" style={{ padding: '14px 16px' }}>
                <div
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    marginBottom: '8px',
                    gap: '6px',
                  }}
                >
                  <span style={{ fontSize: '0.82rem', fontWeight: 800, color: 'var(--text-white)' }}>
                    {isAtPoint(myParticipantRecord, targetCoords)
                      ? '📍 ¡Llegada confirmada en vivo!'
                      : '⚡ Pulso rápido (1 toque)'}
                  </span>
                  <div style={{ display: 'flex', gap: '6px' }}>
                    <button
                      type="button"
                      className="radar-btn-sim"
                      onClick={() => refreshCurrentGps(true)}
                      title="Actualizar posición GPS ahora"
                    >
                      🔄 GPS
                    </button>
                  </div>
                </div>
                {(gpsStatus === 'denied' || gpsStatus === 'unavailable') && (
                  <p style={{ fontSize: '0.74rem', color: 'var(--danger-text)', marginBottom: '8px' }}>
                    ⚠️{' '}
                    {gpsStatus === 'denied'
                      ? 'El navegador bloqueó tu ubicación GPS. Activa los permisos de Ubicación para registrar tu llegada.'
                      : 'Este dispositivo no reporta señal GPS disponible.'}
                  </p>
                )}
                {gpsStatus === 'calibrating' && (
                  <p style={{ fontSize: '0.73rem', color: 'var(--text-gray)', marginBottom: '8px' }}>
                    📡 Calibrando precisión GPS...
                    {gpsAccuracyMeters ? ` (lectura actual ±${gpsAccuracyMeters}m > 100m, ignorada)` : ''}
                  </p>
                )}
                {gpsStatus === 'searching' && (
                  <p style={{ fontSize: '0.73rem', color: 'var(--text-gray)', marginBottom: '8px' }}>
                    ⏳ Esperando señal GPS de tu dispositivo para calcular distancia al punto...
                  </p>
                )}
                {hasReliableGpsFix && !isAtPoint(myParticipantRecord, targetCoords) && (
                  <p style={{ fontSize: '0.73rem', color: 'var(--text-gray)', marginBottom: '8px' }}>
                    Distancia actual al punto: <b style={{ color: 'var(--text-white)' }}>{distanceETA.distanceLabel}</b>
                    {gpsAccuracyMeters ? ` (precisión ±${gpsAccuracyMeters}m)` : ''} — Check-in automático al entrar en 50m.
                  </p>
                )}
                <div className="pulse-grid">
                  {PULSE_OPTIONS.map((pulse) => {
                    const isCurrent = myParticipantRecord?.quickPulse === pulse;
                    return (
                      <button
                        key={pulse}
                        type="button"
                        className={`pulse-chip-btn ${isCurrent ? 'active' : ''}`}
                        onClick={() => handleQuickPulse(pulse)}
                        disabled={sendingPulse}
                      >
                        {pulse}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

          {/* Lista de Participantes en Tiempo Real */}
          <div className="card-dark" style={{ padding: '16px' }}>
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                marginBottom: '10px',
              }}
            >
              <h4
                id="participants-title"
                style={{ fontSize: '0.95rem', margin: 0, color: 'var(--text-white)' }}
              >
                En la sala ({liveParticipants.length})
              </h4>
              {liveParticipants.length > 0 && (
                <span style={{ fontSize: '0.75rem', color: 'var(--accent-ink)', fontWeight: 700 }}>
                  {arrivedCount} en el punto
                </span>
              )}
            </div>

            {!authUser ? (
              <p style={{ fontSize: '0.8rem', color: 'var(--text-gray)', margin: 0 }}>
                Conecta tu cuenta de Google para ver quién ya va en camino en tiempo real.
              </p>
            ) : liveParticipants.length === 0 ? (
              <p style={{ fontSize: '0.8rem', color: 'var(--text-gray)', margin: 0 }}>
                {livePlanId
                  ? 'Sincronizando participantes en vivo...'
                  : 'Crea un enlace para activar el radar multiusuario.'}
              </p>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                {liveParticipants.map((p) => {
                  const isMe = p.uid === authUser?.uid;
                  const hasCoords = hasValidParticipantCoords(p);
                  const realDist = hasCoords
                    ? calculateHaversineDistanceMeters(
                        p.lat as number,
                        p.lng as number,
                        targetCoords[0],
                        targetCoords[1]
                      )
                    : null;
                  const arrived = isAtPoint(p, targetCoords);
                  const pDist = realDist !== null ? formatDistanceETA(realDist) : null;
                  const pendingLabel =
                    p.status === 'Calibrando precisión GPS...'
                      ? 'Calibrando precisión GPS...'
                      : 'Esperando señal GPS...';
                  return (
                    <div key={p.uid} className={`participant-row ${isMe ? 'is-me' : ''}`}>
                      <div style={{ minWidth: 0 }}>
                        <div
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            gap: '6px',
                            fontSize: '0.86rem',
                            color: 'var(--text-white)',
                            fontWeight: 700,
                          }}
                        >
                          <span>{p.avatar || '👤'}</span>
                          <span
                            style={{
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                            }}
                          >
                            {p.name}
                            {isMe ? ' (Tú)' : ''}
                          </span>
                          {p.role === 'host' && (
                            <span
                              style={{
                                background: 'var(--accent-soft)',
                                color: 'var(--accent-ink)',
                                padding: '2px 6px',
                                borderRadius: '6px',
                                fontSize: '0.68rem',
                                fontWeight: 800,
                              }}
                            >
                              Host
                            </span>
                          )}
                        </div>
                        {p.quickPulse && (
                          <div
                            style={{
                              fontSize: '0.72rem',
                              color: 'var(--text-gray)',
                              marginTop: '2px',
                            }}
                          >
                            {p.quickPulse}
                          </div>
                        )}
                      </div>
                      <span
                        style={{
                          fontSize: '0.78rem',
                          fontWeight: 700,
                          color: !hasCoords
                            ? 'var(--text-gray)'
                            : arrived
                            ? 'var(--accent-ink)'
                            : 'var(--warn-eta-text)',
                          textAlign: 'right',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {!hasCoords
                          ? pendingLabel
                          : arrived
                          ? '📍 En el punto ✅'
                          : `🚀 A ${pDist?.distanceLabel}`}
                      </span>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          <div className="view-footer">
            {livePlan?.status === 'finished' ? (
              <button
                className="btn-neon"
                onClick={() => switchView('view-memory')}
                style={{ marginBottom: '8px' }}
              >
                📸 Ver & Descargar Recuerdo Colectivo
              </button>
            ) : (
              (isHostOfCurrentPlan || !livePlanId) && (
                <button
                  className="btn-neon"
                  onClick={finishPlanAndCapture}
                  disabled={finishingPlan}
                  style={{ backgroundColor: '#ff6b6b', color: '#fff', marginBottom: '8px' }}
                >
                  {finishingPlan ? 'Finalizando...' : '🏁 Finalizar Encuentro & Recuerdo'}
                </button>
              )
            )}
            <button
              className="btn-neon"
              onClick={() => switchView('view-map')}
              style={
                activeAllyVenue
                  ? {
                      background: 'var(--accent-emerald)',
                      color: '#06110B',
                    }
                  : {
                      background: 'var(--card-dark)',
                      color: 'var(--text-white)',
                      border: '1px solid var(--card-border)',
                    }
              }
            >
              {activeAllyVenue ? 'Ver Radar del Reto en Vivo 🎯' : 'Ver Mapa en Vivo'}
            </button>
          </div>
        </div>

        {/* ========================================
             VISTA 4: RECUERDO / POSTAL & SELFIE COLECTIVA
             ======================================== */}
        <div
          id="view-memory"
          className={`solid-view ${currentView === 'view-memory' ? 'active' : ''}`}
        >
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              marginBottom: '12px',
            }}
          >
            <h3
              style={{ cursor: 'pointer', fontSize: '0.95rem', color: 'var(--text-gray)' }}
              onClick={() => switchView('view-map')}
            >
              ← Volver al Mapa
            </h3>
            <span style={{ fontWeight: 800, color: 'var(--accent-ink)' }}>
              Recuerdo Colectivo 📸
            </span>
          </div>

          <div className="style-selector">
            <div
              className={`style-btn ${currentStyle === 'postal' ? 'active' : ''}`}
              onClick={() => setMemoryStyle('postal')}
            >
              ✉️ Postal Pro
            </div>
            <div
              className={`style-btn ${currentStyle === 'collage' ? 'active' : ''}`}
              onClick={() => setMemoryStyle('collage')}
            >
              📸 Collage
            </div>
            <div
              className={`style-btn ${currentStyle === 'meme' ? 'active' : ''}`}
              onClick={() => setMemoryStyle('meme')}
            >
              🤪 Vibe / Meme
            </div>
          </div>

          <div className="postal-card-dark" id="memory-card-preview">
            <div
              className="postal-img-container"
              id="image-box"
              onClick={() => fileInputRef.current?.click()}
            >
              {uploadedPhoto ? (
                <img
                  id="uploaded-photo"
                  src={uploadedPhoto}
                  alt="Selfie grupal"
                  style={{ width: '100%', height: '100%', objectFit: 'cover' }}
                />
              ) : (
                <span id="camera-icon-placeholder" style={{ textAlign: 'center' }}>
                  📷
                  <br />
                  <span style={{ fontSize: '0.75rem', color: 'var(--text-gray)' }}>
                    Toca para tomar selfie grupal
                  </span>
                </span>
              )}
            </div>
            <input
              ref={fileInputRef}
              type="file"
              id="selfie-input"
              accept="image/*"
              capture="environment"
              style={{ display: 'none' }}
              onChange={handleImageUpload}
            />

            <h3 style={{ marginBottom: '4px', fontSize: '1.2rem' }} id="postal-title">
              {postalTitle}
            </h3>
            <p
              style={{ fontSize: '0.8rem', color: 'var(--accent-ink)', fontWeight: 700 }}
              id="postal-tagline"
            >
              ✨ Vibe: {selectedVibeText}
            </p>
            <p style={{ fontSize: '0.75rem', color: 'var(--text-gray)', marginTop: '4px' }}>
              {formattedTodayDate}
            </p>

            <div
              style={{
                display: 'flex',
                flexWrap: 'wrap',
                justifyContent: 'center',
                gap: '6px',
                marginTop: '10px',
              }}
            >
              {memoryAttendees.map((att, idx) => (
                <span
                  key={`${att.name}-${idx}`}
                  style={{
                    fontSize: '0.72rem',
                    fontWeight: 700,
                    padding: '4px 9px',
                    borderRadius: '10px',
                    background: 'var(--chip-bg)',
                    border:
                      att.role === 'Host'
                        ? '1px solid var(--accent-border)'
                        : '1px solid var(--card-border)',
                    color: att.role === 'Host' ? 'var(--accent-ink)' : 'var(--text-white)',
                  }}
                >
                  {att.avatar} {att.name}
                </span>
              ))}
            </div>
          </div>

          <div className="card-dark" style={{ padding: '12px', textAlign: 'center' }}>
            <p style={{ fontSize: '0.8rem', fontStyle: 'italic', color: 'var(--text-gray)' }} id="memory-quote">
              {getMemoryQuote()}
            </p>
          </div>

          <div className="view-footer" style={{ display: 'flex', gap: '10px' }}>
            <button
              className="input-dark"
              style={{
                flex: 1,
                textAlign: 'center',
                cursor: 'pointer',
                fontWeight: 700,
                background: 'var(--card-dark)',
              }}
              onClick={handleSavePostal}
            >
              Guardar 💾
            </button>
            <button className="btn-neon" style={{ flex: 1, marginTop: 0 }} onClick={shareMemory}>
              Compartir 🚀
            </button>
          </div>
        </div>

        {/* Banner destacado de confirmación de llegada al perímetro */}
        {arrivalBannerMessage && (
          <div
            className="arrival-banner"
            role="status"
            aria-live="assertive"
            onClick={() => setArrivalBannerMessage(null)}
          >
            {arrivalBannerMessage}
          </div>
        )}

        {/* Non-blocking Dark Pro Toast */}
        {toastMessage && <div className="toast-banner">{toastMessage}</div>}
      </div>
    </div>
  );
}
