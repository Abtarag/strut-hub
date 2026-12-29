import type { FrameParams, MeshPrepParams } from './types';
import type { UnitMode } from './export/cutDrawings';
import type { ScaleRefKind } from './viewport/AssemblyViewport';

export interface SavedSession {
  version: 1;
  savedAt: number;
  modelKind: 'sample' | 'upload';
  sampleId: string;
  modelName: string;
  uploadedBytes?: Uint8Array;
  prepParams: MeshPrepParams;
  frameParams: FrameParams;
  cutUnit: UnitMode;
  showTapeMarks: boolean;
  expertMode: boolean;
  scaleRefKind: ScaleRefKind;
}

const DB_NAME = 'struthub_autosave';
const STORE_NAME = 'session';
const SESSION_KEY = 'current';

function openDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function saveSession(state: SavedSession): Promise<void> {
  const db = await openDb();
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).put(state, SESSION_KEY);
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        resolve();
      };
    } catch {
      db.close();
      resolve();
    }
  });
}

export async function loadSession(): Promise<SavedSession | null> {
  const db = await openDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get(SESSION_KEY);
      req.onsuccess = () => {
        db.close();
        const val = req.result as SavedSession | undefined;
        resolve(val && val.version === 1 ? val : null);
      };
      req.onerror = () => {
        db.close();
        resolve(null);
      };
    } catch {
      db.close();
      resolve(null);
    }
  });
}

export async function clearSession(): Promise<void> {
  const db = await openDb();
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).delete(SESSION_KEY);
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        resolve();
      };
    } catch {
      db.close();
      resolve();
    }
  });
}
