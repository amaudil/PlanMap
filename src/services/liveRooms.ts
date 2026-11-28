import {
  collection,
  doc,
  getDoc,
  onSnapshot,
  query,
  serverTimestamp,
  setDoc,
  Timestamp,
  updateDoc,
  where,
  writeBatch,
} from 'firebase/firestore';
import { db, handleFirestoreError, OperationType } from '../firebase';
import { calculateHaversineDistanceMeters } from '../utils/geofencing';

export type PlanLocationMode = 'free' | 'ally';

export interface LivePlanDoc {
  id: string;
  title: string;
  vibe: string;
  scheduledTime?: string;
  mode?: PlanLocationMode;
  allyId?: string | null;
  targetLat: number;
  targetLng: number;
  hostId: string;
  hostName: string;
  status: 'active' | 'finished';
  createdAt?: Timestamp | null;
  updatedAt?: Timestamp | null;
}

export type ParticipantGpsStatus =
  | 'Esperando señal GPS...'
  | 'Calibrando precisión GPS...'
  | 'on_the_way'
  | 'arrived';

export interface LiveParticipantDoc {
  uid: string;
  planId: string;
  name: string;
  avatar: string;
  role: 'host' | 'guest';
  status: ParticipantGpsStatus;
  atPoint?: boolean;
  quickPulse: string;
  lat: number | null;
  lng: number | null;
  distanceMeters: number | null;
  etaLabel: string;
  joinedAt?: Timestamp | null;
  updatedAt?: Timestamp | null;
}

// =========================================================
// BLUEPRINT LIMITS (Synced with firebase-blueprint.json)
// =========================================================
const MAX_TITLE_LEN = 100;
const MAX_VIBE_LEN = 40;
const MAX_SCHEDULED_TIME_LEN = 32;
const MAX_ALLY_ID_LEN = 40;
const MAX_HOST_NAME_LEN = 50;
const MAX_PARTICIPANT_NAME_LEN = 40;
const MAX_AVATAR_LEN = 12;
const MAX_PULSE_LEN = 60;
const MAX_ETA_LEN = 40;
const MAX_DISTANCE_METERS = 20000000;
const STRICT_GEOFENCE_METERS = 50;

export function isAtPoint(
  participant: Pick<LiveParticipantDoc, 'lat' | 'lng' | 'distanceMeters'> | null | undefined,
  targetCoords?: [number, number]
): boolean {
  if (!participant) return false;
  const { lat, lng, distanceMeters } = participant;
  if (
    lat === null ||
    lng === null ||
    typeof lat !== 'number' ||
    typeof lng !== 'number' ||
    !Number.isFinite(lat) ||
    !Number.isFinite(lng) ||
    lat < -90 ||
    lat > 90 ||
    lng < -180 ||
    lng > 180
  ) {
    return false;
  }
  if (
    typeof distanceMeters !== 'number' ||
    Number.isNaN(distanceMeters) ||
    !Number.isFinite(distanceMeters) ||
    distanceMeters < 0 ||
    distanceMeters > STRICT_GEOFENCE_METERS
  ) {
    return false;
  }
  if (targetCoords) {
    const liveDist = calculateHaversineDistanceMeters(lat, lng, targetCoords[0], targetCoords[1]);
    if (!Number.isFinite(liveDist) || liveDist > STRICT_GEOFENCE_METERS) {
      return false;
    }
  }
  return true;
}

export const hasArrived = isAtPoint;

function clampStr(val: string, maxLen: number, fallback: string): string {
  const trimmed = (val || '').trim();
  if (!trimmed) return fallback;
  return trimmed.slice(0, maxLen);
}

function clampTargetLat(lat: number): number {
  if (!Number.isFinite(lat)) return 8.9824;
  return Math.max(-90, Math.min(90, lat));
}

function clampTargetLng(lng: number): number {
  if (!Number.isFinite(lng)) return -79.5199;
  return Math.max(-180, Math.min(180, lng));
}

function sanitizeParticipantTelemetry(params: {
  lat: number | null;
  lng: number | null;
  distanceMeters: number | null;
  etaLabel: string;
  isInside: boolean;
  pendingStatus?: 'Esperando señal GPS...' | 'Calibrando precisión GPS...';
}): {
  lat: number | null;
  lng: number | null;
  distanceMeters: number | null;
  etaLabel: string;
  status: ParticipantGpsStatus;
  atPoint: boolean;
} {
  const pendingLabel = params.pendingStatus || 'Esperando señal GPS...';
  const hasValidCoords =
    params.lat !== null &&
    params.lng !== null &&
    typeof params.lat === 'number' &&
    Number.isFinite(params.lat) &&
    params.lat >= -90 &&
    params.lat <= 90 &&
    typeof params.lng === 'number' &&
    Number.isFinite(params.lng) &&
    params.lng >= -180 &&
    params.lng <= 180 &&
    typeof params.distanceMeters === 'number' &&
    !Number.isNaN(params.distanceMeters) &&
    Number.isFinite(params.distanceMeters) &&
    params.distanceMeters >= 0;

  if (!hasValidCoords) {
    return {
      lat: null,
      lng: null,
      distanceMeters: null,
      etaLabel: pendingLabel,
      status: pendingLabel,
      atPoint: false,
    };
  }

  const cleanDist = Math.min(MAX_DISTANCE_METERS, Math.round(params.distanceMeters as number));
  const arrived =
    params.isInside &&
    isAtPoint({ lat: params.lat, lng: params.lng, distanceMeters: cleanDist });
  return {
    lat: params.lat as number,
    lng: params.lng as number,
    distanceMeters: cleanDist,
    etaLabel: clampStr(params.etaLabel, MAX_ETA_LEN, arrived ? '¡Estás en el punto!' : 'En camino'),
    status: arrived ? 'arrived' : 'on_the_way',
    atPoint: arrived,
  };
}

export function generateSafePlanId(): string {
  const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
  let suffix = '';
  const bytes = new Uint8Array(10);
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
    crypto.getRandomValues(bytes);
    for (let i = 0; i < bytes.length; i++) {
      suffix += chars[bytes[i] % chars.length];
    }
  } else {
    suffix = Math.random().toString(36).slice(2, 12);
  }
  return `plan_${suffix}`;
}

export async function createLivePlanRoom(params: {
  planId: string;
  title: string;
  vibe: string;
  scheduledTime: string;
  mode: PlanLocationMode;
  allyId: string | null;
  targetLat: number;
  targetLng: number;
  hostUid: string;
  hostName: string;
  hostAvatar: string;
  hostLat: number | null;
  hostLng: number | null;
  distanceMeters: number | null;
  etaLabel: string;
  isInside: boolean;
}): Promise<void> {
  const { planId, hostUid } = params;
  const planPath = `plans/${planId}`;
  const participantPath = `plans/${planId}/participants/${hostUid}`;

  const cleanTitle = clampStr(params.title, MAX_TITLE_LEN, 'Plan en grupo');
  const cleanVibe = clampStr(params.vibe, MAX_VIBE_LEN, '☕ Chill');
  const cleanScheduledTime = clampStr(params.scheduledTime, MAX_SCHEDULED_TIME_LEN, 'Ahora');
  const rawAllyId = (params.allyId || '').trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, MAX_ALLY_ID_LEN);
  const cleanMode: PlanLocationMode = params.mode === 'ally' && rawAllyId ? 'ally' : 'free';
  const cleanAllyId = cleanMode === 'ally' ? rawAllyId : null;
  const cleanHostName = clampStr(params.hostName, MAX_HOST_NAME_LEN, 'Anfitrión');
  const cleanParticipantName = clampStr(params.hostName, MAX_PARTICIPANT_NAME_LEN, 'Anfitrión');
  const cleanAvatar = clampStr(params.hostAvatar, MAX_AVATAR_LEN, '⚡');
  const telemetry = sanitizeParticipantTelemetry({
    lat: params.hostLat,
    lng: params.hostLng,
    distanceMeters: params.distanceMeters,
    etaLabel: params.etaLabel,
    isInside: params.isInside,
  });

  try {
    const batch = writeBatch(db);
    const planRef = doc(db, 'plans', planId);
    const hostParticipantRef = doc(db, 'plans', planId, 'participants', hostUid);

    batch.set(planRef, {
      title: cleanTitle,
      vibe: cleanVibe,
      scheduledTime: cleanScheduledTime,
      mode: cleanMode,
      allyId: cleanAllyId,
      targetLat: clampTargetLat(params.targetLat),
      targetLng: clampTargetLng(params.targetLng),
      hostId: hostUid,
      hostName: cleanHostName,
      status: 'active',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });

    batch.set(hostParticipantRef, {
      uid: hostUid,
      planId,
      name: cleanParticipantName,
      avatar: cleanAvatar,
      role: 'host',
      status: telemetry.status,
      atPoint: telemetry.atPoint,
      quickPulse: '⚡ Sala creada',
      lat: telemetry.lat,
      lng: telemetry.lng,
      distanceMeters: telemetry.distanceMeters,
      etaLabel: telemetry.etaLabel,
      joinedAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });

    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, `${planPath} & ${participantPath}`);
  }
}

export async function fetchPlanById(planId: string): Promise<LivePlanDoc | null> {
  const path = `plans/${planId}`;
  try {
    const snap = await getDoc(doc(db, 'plans', planId));
    if (!snap.exists()) return null;
    return { id: snap.id, ...(snap.data() as Omit<LivePlanDoc, 'id'>) };
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, path);
  }
}

export async function joinOrUpdateGuestInRoom(params: {
  planId: string;
  uid: string;
  name: string;
  avatar: string;
}): Promise<void> {
  const { planId, uid } = params;
  const path = `plans/${planId}/participants/${uid}`;
  const cleanName = clampStr(params.name, MAX_PARTICIPANT_NAME_LEN, 'Invitado');
  const cleanAvatar = clampStr(params.avatar, MAX_AVATAR_LEN, '🏃');

  // Al entrar o reconectarse al enlace, siempre limpiar a null antes de recibir el primer watchPosition real
  const resetState = {
    lat: null,
    lng: null,
    distanceMeters: null,
    atPoint: false,
    status: 'Esperando señal GPS...' as const,
    etaLabel: 'Esperando señal GPS...',
    quickPulse: '🚀 Voy en camino',
  };

  try {
    const participantRef = doc(db, 'plans', planId, 'participants', uid);
    const existingSnap = await getDoc(participantRef);

    if (!existingSnap.exists()) {
      await setDoc(participantRef, {
        uid,
        planId,
        name: cleanName,
        avatar: cleanAvatar,
        role: 'guest',
        ...resetState,
        joinedAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(participantRef, {
        name: cleanName,
        avatar: cleanAvatar,
        ...resetState,
        updatedAt: serverTimestamp(),
      });
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function syncMyTelemetry(params: {
  planId: string;
  uid: string;
  lat: number | null;
  lng: number | null;
  distanceMeters: number | null;
  etaLabel: string;
  isInside: boolean;
  pendingStatus?: 'Esperando señal GPS...' | 'Calibrando precisión GPS...';
}): Promise<void> {
  const { planId, uid } = params;
  const path = `plans/${planId}/participants/${uid}`;
  const telemetry = sanitizeParticipantTelemetry({
    lat: params.lat,
    lng: params.lng,
    distanceMeters: params.distanceMeters,
    etaLabel: params.etaLabel,
    isInside: params.isInside,
    pendingStatus: params.pendingStatus,
  });

  try {
    await updateDoc(doc(db, 'plans', planId, 'participants', uid), {
      status: telemetry.status,
      atPoint: telemetry.atPoint,
      lat: telemetry.lat,
      lng: telemetry.lng,
      distanceMeters: telemetry.distanceMeters,
      etaLabel: telemetry.etaLabel,
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function sendQuickPulse(params: {
  planId: string;
  uid: string;
  name: string;
  avatar: string;
  quickPulse: string;
}): Promise<void> {
  const { planId, uid } = params;
  const path = `plans/${planId}/participants/${uid}`;

  try {
    await updateDoc(doc(db, 'plans', planId, 'participants', uid), {
      name: clampStr(params.name, MAX_PARTICIPANT_NAME_LEN, 'Participante'),
      avatar: clampStr(params.avatar, MAX_AVATAR_LEN, '⚡'),
      quickPulse: clampStr(params.quickPulse, MAX_PULSE_LEN, ''),
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function finishLivePlan(planId: string): Promise<void> {
  const path = `plans/${planId}`;
  try {
    await updateDoc(doc(db, 'plans', planId), {
      status: 'finished',
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export function subscribeToPlan(
  planId: string,
  onPlan: (plan: LivePlanDoc | null) => void,
  onError?: (err: unknown) => void
) {
  const path = `plans/${planId}`;
  return onSnapshot(
    doc(db, 'plans', planId),
    (snapshot) => {
      if (!snapshot.exists()) {
        onPlan(null);
        return;
      }
      onPlan({ id: snapshot.id, ...(snapshot.data() as Omit<LivePlanDoc, 'id'>) });
    },
    (error) => {
      if (onError) onError(error);
      handleFirestoreError(error, OperationType.GET, path);
    }
  );
}

export function subscribeToParticipants(
  planId: string,
  onParticipants: (participants: LiveParticipantDoc[]) => void,
  onError?: (err: unknown) => void
) {
  const path = `plans/${planId}/participants`;
  const q = query(collection(db, 'plans', planId, 'participants'), where('planId', '==', planId));

  return onSnapshot(
    q,
    (snapshot) => {
      const list: LiveParticipantDoc[] = [];
      snapshot.forEach((docSnap) => {
        list.push(docSnap.data() as LiveParticipantDoc);
      });
      // Ordenar: Host primero, luego llegados con GPS real, luego por distancia ascendente
      list.sort((a, b) => {
        if (a.role === 'host' && b.role !== 'host') return -1;
        if (b.role === 'host' && a.role !== 'host') return 1;
        const aHasGps = typeof a.lat === 'number' && typeof a.lng === 'number';
        const bHasGps = typeof b.lat === 'number' && typeof b.lng === 'number';
        const aArrived = isAtPoint(a);
        const bArrived = isAtPoint(b);
        if (aArrived && !bArrived) return -1;
        if (bArrived && !aArrived) return 1;
        if (aHasGps && !bHasGps) return -1;
        if (bHasGps && !aHasGps) return 1;
        const distA = typeof a.distanceMeters === 'number' ? a.distanceMeters : Number.POSITIVE_INFINITY;
        const distB = typeof b.distanceMeters === 'number' ? b.distanceMeters : Number.POSITIVE_INFINITY;
        return distA - distB;
      });
      onParticipants(list);
    },
    (error) => {
      if (onError) onError(error);
      handleFirestoreError(error, OperationType.LIST, path);
    }
  );
}
