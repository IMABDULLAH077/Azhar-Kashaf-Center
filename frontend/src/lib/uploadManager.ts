import {
  cancelOrDeleteUpload,
  uploadToReservedSlot,
  type CreatedQrRecord,
  type ReservedUploadSlot,
} from './api';
import type { SourceTab, UploadCategory } from './fileCheck';

export type ManagedUploadStatus = 'uploading' | 'ready' | 'error' | 'cancelled';

export interface ManagedUpload {
  id: string;
  shortUrl: string;
  deleteToken: string;
  uploadToken: string;
  status: ManagedUploadStatus;
  progress: number;
  error?: string;
  downloaded: boolean;
  abortController: AbortController;
  promise: Promise<CreatedQrRecord>;
}

const activeUploads = new Map<string, ManagedUpload>();
const backgroundListeners = new Set<() => void>();

function notifyBackgroundListeners() {
  for (const listener of backgroundListeners) {
    listener();
  }
}

export function getManagedUpload(id: string): ManagedUpload | undefined {
  return activeUploads.get(id);
}

export function hasPendingDownloadedUploads(): boolean {
  for (const entry of activeUploads.values()) {
    if (entry.downloaded && entry.status === 'uploading') {
      return true;
    }
  }
  return false;
}

export function subscribeBackgroundUploads(listener: () => void): () => void {
  backgroundListeners.add(listener);
  return () => {
    backgroundListeners.delete(listener);
  };
}

export function startManagedReservedUpload(params: {
  reserved: ReservedUploadSlot;
  file: File;
  category: UploadCategory;
  sourceTab?: SourceTab;
  onProgress?: (pct: number) => void;
}): ManagedUpload {
  const { reserved, file, category, sourceTab, onProgress } = params;
  const abortController = new AbortController();

  const entry: ManagedUpload = {
    id: reserved.id,
    shortUrl: reserved.shortUrl,
    deleteToken: reserved.deleteToken,
    uploadToken: reserved.uploadToken,
    status: 'uploading',
    progress: 0,
    downloaded: false,
    abortController,
    promise: Promise.resolve({} as CreatedQrRecord),
  };

  activeUploads.set(reserved.id, entry);

  entry.promise = uploadToReservedSlot({
    id: reserved.id,
    uploadToken: reserved.uploadToken,
    file,
    category,
    sourceTab,
    signal: abortController.signal,
    onProgress: (pct) => {
      entry.progress = pct;
      onProgress?.(pct);
    },
  })
    .then((record) => {
      entry.status = 'ready';
      entry.progress = 100;
      notifyBackgroundListeners();
      // Keep completed record briefly? No need once ready unless still referenced
      if (entry.downloaded) {
        activeUploads.delete(entry.id);
      }
      return {
        ...record,
        deleteToken: record.deleteToken || entry.deleteToken,
      };
    })
    .catch((err) => {
      if ((err as Error)?.name === 'AbortError' || abortController.signal.aborted) {
        entry.status = 'cancelled';
      } else {
        entry.status = 'error';
        entry.error = err instanceof Error ? err.message : 'Upload failed. Please retry.';
      }
      notifyBackgroundListeners();
      throw err;
    });

  return entry;
}

export function markManagedUploadDownloaded(id: string): void {
  const entry = activeUploads.get(id);
  if (!entry) return;
  entry.downloaded = true;
  if (entry.status === 'ready') {
    activeUploads.delete(id);
  }
  notifyBackgroundListeners();
}

export function handleChangeFileForUpload(id: string): {
  keptInBackground: boolean;
  stillUploading: boolean;
} {
  const entry = activeUploads.get(id);
  if (!entry) {
    return { keptInBackground: false, stillUploading: false };
  }

  if (entry.downloaded) {
    // User already downloaded a PDF whose QR points to this ID — keep upload alive!
    if (entry.status === 'ready') {
      activeUploads.delete(id);
      return { keptInBackground: false, stillUploading: false };
    }
    notifyBackgroundListeners();
    return { keptInBackground: true, stillUploading: entry.status === 'uploading' };
  }

  // Not downloaded yet: abort in-flight XHR and clean up reservation + R2 object on server
  entry.status = 'cancelled';
  entry.abortController.abort();
  activeUploads.delete(id);
  void cancelOrDeleteUpload(entry.id, entry.deleteToken).catch(() => {});
  notifyBackgroundListeners();
  return { keptInBackground: false, stillUploading: false };
}
