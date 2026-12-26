import { Injectable, inject } from '@angular/core';
import { Firestore, collection, addDoc, doc, setDoc, deleteDoc, DocumentReference } from '@angular/fire/firestore';
import { SqliteStorageService } from './sqlite-storage.service';
import { FirestoreSecurityService } from './firestore-security.service';
import { LoggerService } from './logger.service';
import { logFirestore } from '../utils/firestore-logger';
import { applyCreateTimestamps, applyUpdateTimestamp } from '../utils/firestore-timestamps';
import { createInventorySaleLockId } from '../../interfaces/inventory-sale-lock.interface';

export interface OfflineDocument {
  id: string;
  collectionName: string;
  data: any;
  isOffline: boolean;
  tempId?: string;
  synced: boolean;
  createdAt: Date;
  uid: string;
  syncId?: string;
  operation?: 'create' | 'update' | 'delete';
}

export interface PendingOfflineOrderSync {
  localOrderId: string;
  invoiceNumber: string;
  storeId: string;
  createdAt: Date;
  totalAmount: number;
  orderSynced: boolean;
  pendingDocumentCount: number;
}

@Injectable({
  providedIn: 'root'
})
export class OfflineDocumentService {
  private firestore = inject(Firestore);
  private sqliteService = inject(SqliteStorageService);
  private securityService = inject(FirestoreSecurityService);
  private logger = inject(LoggerService);
  private syncPromise: Promise<{ synced: number; failed: number }> | null = null;
  private readonly documentSyncedListeners = new Set<(document: OfflineDocument) => void | Promise<void>>();

  constructor() {
    if (typeof window !== 'undefined') {
      window.addEventListener('online', () => {
        void this.syncOfflineDocuments().catch(error => {
          this.logger.error('Automatic offline sync failed', { area: 'offline' }, error);
        });
      });

      if (navigator.onLine) {
        window.setTimeout(() => {
          void this.syncOfflineDocuments().catch(error => {
            this.logger.error('Startup offline sync failed', { area: 'offline' }, error);
          });
        }, 0);
      }
    }
  }

  /**
   * Create document with offline/online hybrid approach - ALWAYS pre-generate ID
   * @param collectionName - Firestore collection name
   * @param data - Document data
   * @returns Promise<string> - Document ID (real or temporary)
   */
  async createDocument(collectionName: string, data: any): Promise<string> {
    try {
      console.log('🔄 OfflineDocumentService.createDocument starting for:', collectionName);
      console.log('📦 Input data:', data);
      
      // Add security fields (works online/offline with SQLite)
      let secureData;
      try {
        secureData = await this.securityService.addSecurityFields(data);
        console.log('✅ Security fields added successfully');
      } catch (securityError) {
        console.error('❌ Failed to add security fields:', securityError);
        throw new Error(`Authentication failed: ${securityError instanceof Error ? securityError.message : 'Unknown auth error'}`);
      }

      // Ensure create timestamps are applied. Use serverTimestamp when online; fallback to ISO when offline.
      const timestampedData = { ...applyCreateTimestamps(secureData, navigator.onLine as boolean), isSync: true };
      console.log('⏰ Timestamps applied, final data:', timestampedData);

      // 🔥 NEW APPROACH: Always generate ID first, then create document
      let documentId: string;
      
      if (navigator.onLine) {
        // ONLINE: Generate real Firestore-compatible ID, then use setDoc()
        documentId = this.generateFirestoreCompatibleId();
        const start = performance.now?.() ?? Date.now();
        await logFirestore(this.logger, {
          api: 'firestore.add',
          area: collectionName,
          collectionPath: collectionName,
          docId: documentId
        }, secureData, async () => {
          await this.createOnlineDocumentWithId(collectionName, documentId, timestampedData);
          return documentId;
        });
        const durationMs = Math.round((performance.now?.() ?? Date.now()) - start);
      } else {
        // OFFLINE: Generate temp ID, store locally for later sync
        documentId = this.generateTempDocumentId(collectionName);
  await this.createOfflineDocument(collectionName, documentId, timestampedData);
        // Log offline queue success as a separate event for visibility
        this.logger.dbSuccess('Queued offline document creation', {
          api: 'offline.queue.add',
          area: collectionName,
          collectionPath: collectionName,
          docId: documentId,
          payload: secureData
        });
      }

      return documentId;
      
    } catch (error) {
      // Log Firestore creation failure
      this.logger.dbFailure('Create document failed', {
        api: 'firestore.add',
        area: collectionName,
        collectionPath: collectionName,
        payload: data
      }, error);
      
  // Fallback: If online creation fails, try offline
  if (navigator.onLine) {
    this.logger.info('Online creation failed, falling back to offline mode', { area: collectionName });
  const secureData = await this.securityService.addSecurityFields(data);
  const timestampedData = { ...applyCreateTimestamps(secureData, false), isSync: false };
    const tempId = this.generateTempDocumentId(collectionName);
  await this.createOfflineDocument(collectionName, tempId, timestampedData);
        this.logger.dbSuccess('Queued offline document after online failure', {
          api: 'offline.queue.add',
          area: collectionName,
          collectionPath: collectionName,
          docId: tempId,
          payload: secureData
        });
        return tempId;
      }
      
      throw error;
    }
  }

  async createDocumentWithId(
    collectionName: string,
    documentId: string,
    data: any,
    forceOffline = false
  ): Promise<string> {
    if (!documentId || documentId.includes('/')) {
      throw new Error(`Invalid document ID for ${collectionName}`);
    }

    const secureData = await this.securityService.addSecurityFields(data);
    const online = navigator.onLine && !forceOffline;
    const timestampedData = { ...applyCreateTimestamps(secureData, online), isSync: online };
    if (!online) {
      const tempId = `temp_${collectionName}_${encodeURIComponent(documentId)}`;
      await this.createOfflineDocument(collectionName, tempId, timestampedData, documentId);
      this.logger.dbSuccess('Queued offline document creation with stable sync ID', {
        api: 'offline.queue.add',
        area: collectionName,
        collectionPath: collectionName,
        docId: tempId
      });
      return tempId;
    }

    try {
      await logFirestore(this.logger, {
        api: 'firestore.set',
        area: collectionName,
        collectionPath: collectionName,
        docId: documentId
      }, secureData, async () => {
        await this.createOnlineDocumentWithId(collectionName, documentId, timestampedData);
        return documentId;
      });
      return documentId;
    } catch (error) {
      if (navigator.onLine && !this.isConnectivityFailure(error)) {
        throw error;
      }
      this.logger.error('Online deterministic document write failed; queueing locally', { area: collectionName }, error);
      const tempId = `temp_${collectionName}_${encodeURIComponent(documentId)}`;
      await this.createOfflineDocument(
        collectionName,
        tempId,
        { ...applyCreateTimestamps({ ...secureData, _offlineCreated: true }, false), isSync: false },
        documentId
      );
      return tempId;
    }
  }

  /**
   * Create document online with Firebase (legacy - using addDoc)
   */
  private async createOnlineDocument(collectionName: string, data: any): Promise<string> {
    try {
  this.logger.debug('Creating document online', { area: collectionName });
      // Ensure server timestamps for create when writing online
  const toWrite = this.cleanForFirestore(applyCreateTimestamps(data, true));
      const collectionRef = collection(this.firestore, collectionName);
      const start = performance.now?.() ?? Date.now();
      const docRef = await addDoc(collectionRef, toWrite);
      const durationMs = Math.round((performance.now?.() ?? Date.now()) - start);
      this.logger.dbSuccess('Firestore add succeeded', {
        api: 'firestore.add',
        area: collectionName,
        collectionPath: collectionName,
        docId: docRef.id,
        durationMs,
        payload: data
      });
      this.logger.info('Online document created', { area: collectionName, payload: { docId: docRef.id } });
      return docRef.id;
    } catch (error) {
      this.logger.error('Online document creation failed', { area: collectionName }, error);
      this.logger.dbFailure('Firestore add failed', {
        api: 'firestore.add',
        area: collectionName,
        collectionPath: collectionName,
        payload: data
      }, error);
      throw error;
    }
  }

  /**
   * Create document online with pre-generated ID using setDoc
   */
  private async createOnlineDocumentWithId(collectionName: string, documentId: string, data: any): Promise<void> {
    try {
  this.logger.debug('Creating document online with pre-generated ID', { area: collectionName, payload: { docId: documentId } });
      const docRef = doc(this.firestore, collectionName, documentId);
      const start = performance.now?.() ?? Date.now();
  const toWrite = this.cleanForFirestore(applyCreateTimestamps(data, true));
  await setDoc(docRef, toWrite);
      const durationMs = Math.round((performance.now?.() ?? Date.now()) - start);
      this.logger.dbSuccess('Firestore set succeeded', {
        api: 'firestore.set',
        area: collectionName,
        collectionPath: collectionName,
        docId: documentId,
        durationMs,
        payload: data
      });
      this.logger.info('Online document created with pre-generated ID', { area: collectionName, payload: { docId: documentId } });
    } catch (error) {
      this.logger.error('Online document creation with ID failed', { area: collectionName, payload: { docId: documentId } }, error);
      this.logger.dbFailure('Firestore set failed', {
        api: 'firestore.set',
        area: collectionName,
        collectionPath: collectionName,
        docId: documentId,
        payload: data
      }, error);
      throw error;
    }
  }

  /**
   * Create document offline with pre-generated ID
   */
  private async createOfflineDocument(
    collectionName: string,
    documentId: string,
    data: any,
    syncId?: string
  ): Promise<void> {
    try {
  this.logger.debug('Creating document offline with ID', { area: collectionName, payload: { docId: documentId } });
      
      // Create offline document record with pre-generated ID
      const offlineDoc: OfflineDocument = {
        id: documentId,
        collectionName,
        data: { ...data, isSync: false },
        isOffline: true,
        tempId: documentId, // Same as ID for offline docs
        synced: false,
        createdAt: new Date(),
        uid: data.uid || 'unknown',
        ...(syncId ? { syncId } : {})
      };

      // Store in SQLite for later sync
      await this.storeOfflineDocument(offlineDoc);
      
      this.logger.info('Offline document created', { area: collectionName, payload: { docId: documentId } });
    } catch (error) {
      this.logger.error('Offline document creation failed', { area: collectionName, payload: { docId: documentId } }, error);
      throw error;
    }
  }

  /**
   * Generate Firestore-compatible document ID (online mode)
   */
  private generateFirestoreCompatibleId(): string {
    // Generate a Firestore-compatible 20-character ID
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    let result = '';
    for (let i = 0; i < 20; i++) {
      result += chars.charAt(Math.floor(Math.random() * chars.length));
    }
    return result;
  }

  /**
   * Generate unique temporary document ID (offline mode)
   */
  private generateTempDocumentId(collectionName: string): string {
    const timestamp = Date.now();
    const random = Math.random().toString(36).substr(2, 9);
    return `temp_${collectionName}_${timestamp}_${random}`;
  }

  /**
   * Store offline document in SQLite
   */
  private async storeOfflineDocument(offlineDoc: OfflineDocument): Promise<void> {
    this.logger.debug('Storing offline document', { area: offlineDoc.collectionName, payload: { docId: offlineDoc.id } });

    try {
      await this.sqliteService.saveOfflineDocument(offlineDoc);
      this.logger.dbSuccess('Offline document stored locally', { api: 'offline.store', area: offlineDoc.collectionName, collectionPath: offlineDoc.collectionName, docId: offlineDoc.id, payload: offlineDoc.data });
    } catch (error) {
      this.logger.error('Failed to store offline document', { area: offlineDoc.collectionName, payload: { docId: offlineDoc.id } }, error);
      throw error;
    }
  }

  /**
   * Get pending documents from the app's queued offline storage.
   */
  private async getPendingDocumentsFromStorage(): Promise<OfflineDocument[]> {
    try {
      return await this.sqliteService.getPendingDocuments();
    } catch (error) {
      this.logger.error('Failed to get pending documents', { area: 'offline' }, error);
      return [];
    }
  }

  /**
   * Update document with offline/online hybrid approach
   * @param collectionName - Firestore collection name
   * @param documentId - Document ID (real or temporary)
   * @param updates - Update data
   */
  async updateDocument(collectionName: string, documentId: string, updates: any): Promise<void> {
    try {
      // Add update security fields
      const secureUpdates = await this.securityService.addUpdateSecurityFields(updates);
      // Ensure updatedAt is set to server timestamp when online
      const timestampedUpdates = applyUpdateTimestamp(secureUpdates, navigator.onLine as boolean);

      if (navigator.onLine && !this.isTempId(documentId)) {
        // ONLINE: Update real document using setDoc with merge
        await this.updateOnlineDocumentWithId(collectionName, documentId, timestampedUpdates);
      } else {
        // OFFLINE: Store update for later sync
        await this.updateOfflineDocument(collectionName, documentId, timestampedUpdates);
      }
    } catch (error) {
      this.logger.error('Document update failed', { area: collectionName, payload: { docId: documentId } }, error);
      throw error;
    }
  }

  /**
   * Delete document with online/offline handling
   */
  async deleteDocument(collectionName: string, documentId: string): Promise<void> {
    try {
      if (this.isTempId(documentId)) {
        await this.sqliteService.deleteOfflineDocument(documentId, collectionName);
        this.logger.dbSuccess('Removed pending offline document (delete temp)', {
          api: 'offline.queue.delete',
          area: collectionName,
          collectionPath: collectionName,
          docId: documentId
        });
        return;
      }

      if (navigator.onLine) {
        // Online delete
        const ref = doc(this.firestore, collectionName, documentId);
        await logFirestore(this.logger, {
          api: 'firestore.delete',
          area: collectionName,
          collectionPath: collectionName,
          docId: documentId
        }, { id: documentId }, async () => {
          await deleteDoc(ref);
          return true;
        });
        return;
      }

      // Offline real ID: queue for later processing
      const pendingDeletes = this.getPendingDeletesFromStorage();
      pendingDeletes.push({ id: documentId, collectionName, createdAt: new Date().toISOString() });
      localStorage.setItem('pendingDeletes', JSON.stringify(pendingDeletes));
      this.logger.dbSuccess('Queued offline delete', {
        api: 'offline.queue.delete',
        area: collectionName,
        collectionPath: collectionName,
        docId: documentId
      });
    } catch (error) {
      this.logger.dbFailure('Delete document failed', {
        api: 'firestore.delete',
        area: collectionName,
        collectionPath: collectionName,
        docId: documentId
      }, error);
      throw error;
    }
  }

  private getPendingDeletesFromStorage(): Array<{ id: string; collectionName: string; createdAt: string }> {
    try {
      const stored = localStorage.getItem('pendingDeletes');
      return stored ? JSON.parse(stored) : [];
    } catch (error) {
      this.logger.error('Failed to get pending deletes', { area: 'offline' }, error);
      return [];
    }
  }

  /**
   * Update document online with Firebase (legacy - using updateDoc)
   */
  private async updateOnlineDocument(collectionName: string, documentId: string, updates: any): Promise<void> {
    try {
      this.logger.debug('Updating document online', { area: collectionName, payload: { docId: documentId } });
      const docRef = doc(this.firestore, collectionName, documentId);
      const start = performance.now?.() ?? Date.now();
      await setDoc(docRef, this.cleanForFirestore(updates), { merge: true });
      const durationMs = Math.round((performance.now?.() ?? Date.now()) - start);
      this.logger.dbSuccess('Firestore update (merge) succeeded', {
        api: 'firestore.update',
        area: collectionName,
        collectionPath: collectionName,
        docId: documentId,
        durationMs,
        payload: updates
      });
      this.logger.info('Online document updated', { area: collectionName, payload: { docId: documentId } });
    } catch (error) {
      this.logger.error('Online document update failed', { area: collectionName, payload: { docId: documentId } }, error);
      this.logger.dbFailure('Firestore update (merge) failed', {
        api: 'firestore.update',
        area: collectionName,
        collectionPath: collectionName,
        docId: documentId,
        payload: updates
      }, error);
      throw error;
    }
  }

  /**
   * Update document online with pre-generated ID using setDoc with merge
   */
  private async updateOnlineDocumentWithId(collectionName: string, documentId: string, updates: any): Promise<void> {
    try {
      this.logger.debug('Updating document online with ID', { area: collectionName, payload: { docId: documentId } });
      const docRef = doc(this.firestore, collectionName, documentId);
      const start = performance.now?.() ?? Date.now();
      await setDoc(docRef, this.cleanForFirestore(updates), { merge: true });
      const durationMs = Math.round((performance.now?.() ?? Date.now()) - start);
      this.logger.dbSuccess('Firestore update (merge) succeeded', {
        api: 'firestore.update',
        area: collectionName,
        collectionPath: collectionName,
        docId: documentId,
        durationMs,
        payload: updates
      });
      this.logger.info('Online document updated with ID', { area: collectionName, payload: { docId: documentId } });
    } catch (error) {
      this.logger.error('Online document update with ID failed', { area: collectionName, payload: { docId: documentId } }, error);
      this.logger.dbFailure('Firestore update (merge) failed', {
        api: 'firestore.update',
        area: collectionName,
        collectionPath: collectionName,
        docId: documentId,
        payload: updates
      }, error);
      throw error;
    }
  }

  /**
   * Update document offline
   */
  private async updateOfflineDocument(collectionName: string, documentId: string, updates: any): Promise<void> {
  this.logger.debug('Updating document offline', { area: collectionName, payload: { docId: documentId } });
    
    try {
      const pendingDocs = await this.getPendingDocumentsFromStorage();
      const docIndex = pendingDocs.findIndex(doc => doc.id === documentId && doc.collectionName === collectionName);
      
      if (docIndex >= 0) {
        // Ensure offline updates contain an ISO updatedAt so UI can show recency
        pendingDocs[docIndex].data = { ...pendingDocs[docIndex].data, ...updates };
        await this.sqliteService.saveOfflineDocument(pendingDocs[docIndex]);
        this.logger.dbSuccess('Queued offline document update', {
          api: 'offline.queue.update',
          area: collectionName,
          collectionPath: collectionName,
          docId: documentId,
          payload: updates
        });
      } else {
        this.logger.warn('Offline document not found for update', { area: collectionName, payload: { docId: documentId } });
      }
    } catch (error) {
      this.logger.error('Failed to update offline document', { area: collectionName, payload: { docId: documentId } }, error);
      this.logger.dbFailure('Queued offline document update failed', {
        api: 'offline.queue.update',
        area: collectionName,
        collectionPath: collectionName,
        docId: documentId,
        payload: updates
      }, error);
      throw error;
    }
  }

  /**
   * Check if document ID is temporary
   */
  private isTempId(documentId: string): boolean {
    return documentId.startsWith('temp_');
  }

  private isConnectivityFailure(error: unknown): boolean {
    const code = typeof error === 'object' && error !== null && 'code' in error
      ? String((error as { code?: unknown }).code || '').toLowerCase()
      : '';
    return !navigator.onLine ||
      ['unavailable', 'deadline-exceeded', 'network-request-failed', 'cancelled'].some(value => code.endsWith(value));
  }

  /**
   * Sync pending offline documents when online
   */
  async syncOfflineDocuments(): Promise<{ synced: number; failed: number }> {
    if (!navigator.onLine) {
      this.logger.info('Cannot sync - still offline', { area: 'offline' });
      return { synced: 0, failed: 0 };
    }

    return this.runOfflineDocumentSync();
  }

  async getPendingOfflineOrders(storeId?: string): Promise<PendingOfflineOrderSync[]> {
    const pendingDocs = await this.getPendingDocumentsFromStorage();
    const orderDocs = pendingDocs.filter(document =>
      document.collectionName === 'orders' &&
      typeof document.data?.invoiceNumber === 'string' &&
      typeof document.data?.storeId === 'string' &&
      (!storeId || document.data.storeId === storeId)
    );

    return orderDocs.flatMap(orderDocument => {
      const relatedOrderIds = new Set([
        orderDocument.id,
        orderDocument.data?._offlineId
      ].filter((id): id is string => typeof id === 'string' && id.length > 0));
      const pendingRelatedCount = pendingDocs.filter(document =>
        !document.synced &&
        relatedOrderIds.has(String(document.data?.orderId || ''))
      ).length;
      const pendingDocumentCount = pendingRelatedCount + (orderDocument.synced ? 0 : 1);
      if (pendingDocumentCount === 0) return [];

      const rawDate = orderDocument.data.date ?? orderDocument.data.createdAt ?? orderDocument.createdAt;
      const parsedDate = rawDate instanceof Date ? rawDate : new Date(rawDate);

      return [{
        localOrderId: orderDocument.id,
        invoiceNumber: orderDocument.data.invoiceNumber,
        storeId: orderDocument.data.storeId,
        createdAt: Number.isNaN(parsedDate.getTime()) ? new Date(orderDocument.createdAt) : parsedDate,
        totalAmount: Number(orderDocument.data.totalAmount ?? orderDocument.data.netAmount ?? 0),
        orderSynced: orderDocument.synced,
        pendingDocumentCount
      }];
    });
  }

  async syncOfflineOrder(
    localOrderId: string,
    storeId: string
  ): Promise<{ synced: number; failed: number }> {
    if (!localOrderId || !storeId) {
      throw new Error('A local order and store are required to sync an offline order.');
    }
    if (!navigator.onLine) {
      throw new Error('Connect to the internet before syncing this offline order.');
    }

    const pendingDocs = await this.getPendingDocumentsFromStorage();
    const orderDocument = pendingDocs.find(document =>
      document.collectionName === 'orders' &&
      document.id === localOrderId &&
      document.data?.storeId === storeId
    );
    if (!orderDocument) {
      throw new Error('Could not find this order in the local offline queue.');
    }

    if (this.syncPromise) {
      await this.syncPromise;
      const refreshedPendingDocs = await this.getPendingDocumentsFromStorage();
      const refreshedOrder = refreshedPendingDocs.find(document =>
        document.collectionName === 'orders' &&
        (document.id === localOrderId || document.data?._offlineId === localOrderId) &&
        document.data?.storeId === storeId
      );
      if (!refreshedOrder) {
        throw new Error('The offline order was removed from the local queue before it could be verified.');
      }
      if (this.hasPendingOfflineOrderDocuments(refreshedPendingDocs, refreshedOrder)) {
        return this.runOfflineDocumentSync(refreshedOrder.id);
      }
      return { synced: 0, failed: 0 };
    }

    return this.runOfflineDocumentSync(orderDocument.id);
  }

  private hasPendingOfflineOrderDocuments(
    pendingDocs: OfflineDocument[],
    orderDocument: OfflineDocument
  ): boolean {
    if (!orderDocument.synced) return true;
    const relatedOrderIds = new Set([
      orderDocument.id,
      orderDocument.data?._offlineId
    ].filter((id): id is string => typeof id === 'string' && id.length > 0));
    return pendingDocs.some(document =>
      !document.synced && relatedOrderIds.has(String(document.data?.orderId || ''))
    );
  }

  private runOfflineDocumentSync(
    targetOrderId?: string
  ): Promise<{ synced: number; failed: number }> {
    if (this.syncPromise) {
      return this.syncPromise;
    }

    let sharedPromise: Promise<{ synced: number; failed: number }>;
    sharedPromise = this.performOfflineDocumentSync(targetOrderId).finally(() => {
      if (this.syncPromise === sharedPromise) this.syncPromise = null;
    });
    this.syncPromise = sharedPromise;
    return sharedPromise;
  }

  private async performOfflineDocumentSync(targetOrderId?: string): Promise<{ synced: number; failed: number }> {

    this.logger.info('Starting offline document sync', { area: 'offline' });
    
  let synced = 0;
  let failed = 0;
  const syncedDocuments: OfflineDocument[] = [];

    try {
  const pendingDocs = await this.getPendingDocumentsFromStorage();
  let targetOrder: OfflineDocument | undefined;
  let eligibleDocs = pendingDocs;
  if (targetOrderId) {
    targetOrder = pendingDocs.find(document =>
      document.collectionName === 'orders' && document.id === targetOrderId
    );
    if (!targetOrder) {
      return { synced, failed };
    }

    const relatedOrderIds = new Set([
      targetOrder.id,
      targetOrder.data?._offlineId
    ].filter((id): id is string => typeof id === 'string' && id.length > 0));
    eligibleDocs = pendingDocs.filter(document =>
      document.id === targetOrder!.id ||
      relatedOrderIds.has(String(document.data?.orderId || ''))
    );

    if (targetOrder.synced && targetOrder.data?._offlineId) {
      for (const relatedDoc of eligibleDocs) {
        if (relatedDoc.data?.orderId === targetOrder.data._offlineId) {
          relatedDoc.data = { ...relatedDoc.data, orderId: targetOrder.id };
          await this.sqliteService.saveOfflineDocument(relatedDoc);
        }
      }
    }
  }

  const unsyncedDocs = eligibleDocs
    .filter(doc => !doc.synced)
    .sort((left, right) => Number(right.collectionName === 'orders') - Number(left.collectionName === 'orders'));
  const failedOrderIds = new Set<string>();

      for (const offlineDoc of unsyncedDocs) {
        const dependencyOrderId = String(offlineDoc.data?.orderId || '');
        if (dependencyOrderId && failedOrderIds.has(dependencyOrderId)) {
          failed++;
          this.logger.error('Skipping offline document because its order failed to sync', {
            area: offlineDoc.collectionName,
            payload: { docId: offlineDoc.id, orderId: dependencyOrderId }
          });
          continue;
        }

        let queuedId = offlineDoc.id;
        try {
          this.logger.debug('Syncing document', { area: offlineDoc.collectionName, payload: { tempId: offlineDoc.tempId } });
          
          const createdAt = new Date(offlineDoc.data?.createdAt ?? offlineDoc.createdAt);
          offlineDoc.data = {
            ...offlineDoc.data,
            createdAt: Number.isNaN(createdAt.getTime()) ? new Date(offlineDoc.createdAt) : createdAt,
            updatedAt: new Date()
          };
          queuedId = offlineDoc.id;
          if (offlineDoc.collectionName === 'ordersSellingTracking' && offlineDoc.syncId) {
            const { orderId, itemIndex, productId, itemCode } = offlineDoc.data || {};
            const normalizedIndex = Number(itemIndex);
            if (orderId && productId && Number.isInteger(normalizedIndex)) {
              offlineDoc.syncId = createInventorySaleLockId(
                String(orderId),
                normalizedIndex,
                String(productId),
                String(itemCode || '')
              );
            }
          }
          offlineDoc.syncId ||= this.generateFirestoreCompatibleId();
          const realDocId = offlineDoc.syncId;
          await this.sqliteService.saveOfflineDocument(offlineDoc);
          await this.createOnlineDocumentWithId(offlineDoc.collectionName, realDocId, { ...offlineDoc.data, isSync: true });
          
          // Mark as synced
          offlineDoc.synced = true;
          offlineDoc.data = { ...offlineDoc.data, isSync: true };
          if (offlineDoc.collectionName === 'orders') {
            offlineDoc.data._offlineId = queuedId;
          }
          offlineDoc.id = realDocId;
          await this.sqliteService.saveOfflineDocument(offlineDoc);
          if (queuedId !== realDocId) {
            await this.sqliteService.deleteOfflineDocument(queuedId, offlineDoc.collectionName);
          }

          if (offlineDoc.collectionName === 'orders') {
            for (const relatedDoc of eligibleDocs) {
              if (relatedDoc.data?.orderId === queuedId) {
                relatedDoc.data.orderId = realDocId;
                await this.sqliteService.saveOfflineDocument(relatedDoc);
              }
            }
          }
          
          syncedDocuments.push(offlineDoc);
          synced++;
          this.logger.info('Document synced', { area: offlineDoc.collectionName, payload: { tempId: offlineDoc.tempId, realId: realDocId } });
        } catch (error) {
          this.logger.error('Failed to sync document', { area: offlineDoc.collectionName, payload: { tempId: offlineDoc.tempId } }, error);
          if (offlineDoc.collectionName === 'orders') {
            failedOrderIds.add(queuedId);
            failedOrderIds.add(offlineDoc.id);
            if (offlineDoc.tempId) failedOrderIds.add(offlineDoc.tempId);
            if (typeof offlineDoc.data?._offlineId === 'string') {
              failedOrderIds.add(offlineDoc.data._offlineId);
            }
          }
          failed++;
        }
      }

      if (!targetOrderId) {
        const pendingDeletes = this.getPendingDeletesFromStorage();
        const remainingDeletes: Array<{ id: string; collectionName: string; createdAt: string }> = [];
        for (const del of pendingDeletes) {
          try {
            const ref = doc(this.firestore, del.collectionName, del.id);
            const start = performance.now?.() ?? Date.now();
            await deleteDoc(ref);
            const durationMs = Math.round((performance.now?.() ?? Date.now()) - start);
            this.logger.dbSuccess('Synced offline delete', {
              api: 'firestore.delete',
              area: del.collectionName,
              collectionPath: del.collectionName,
              docId: del.id,
              durationMs
            });
            synced++;
          } catch (error) {
            this.logger.dbFailure('Failed to sync offline delete', {
              api: 'firestore.delete',
              area: del.collectionName,
              collectionPath: del.collectionName,
              docId: del.id
            }, error);
            remainingDeletes.push(del);
            failed++;
          }
        }
        localStorage.setItem('pendingDeletes', JSON.stringify(remainingDeletes));
      }
      
    } catch (error) {
      this.logger.error('Sync process failed', { area: 'offline' }, error);
    }

    for (const syncedDocument of syncedDocuments) {
      for (const listener of this.documentSyncedListeners) {
        try {
          await listener(syncedDocument);
        } catch (error) {
          this.logger.error('Post-sync processing failed', {
            area: syncedDocument.collectionName,
            payload: { docId: syncedDocument.id }
          }, error);
        }
      }
    }

    this.logger.info('Sync completed', { area: 'offline', payload: { synced, failed } });
    return { synced, failed };
  }

  /**
   * Get document ID status (real vs temporary)
   */
  getDocumentStatus(documentId: string): { isTemp: boolean; needsSync: boolean } {
    const isTemp = this.isTempId(documentId);
    return {
      isTemp,
      needsSync: isTemp && navigator.onLine
    };
  }

  /**
   * Get all pending offline documents (for debugging)
   */
  async getPendingDocuments(): Promise<OfflineDocument[]> {
    return this.getPendingDocumentsFromStorage();
  }

  onDocumentSynced(listener: (document: OfflineDocument) => void | Promise<void>): () => void {
    this.documentSyncedListeners.add(listener);
    return () => this.documentSyncedListeners.delete(listener);
  }

  /**
   * Clear all pending documents (for testing)
   */
  async clearPendingDocuments(): Promise<void> {
    await this.sqliteService.clearOfflineDocuments();
    this.logger.info('All pending documents cleared', { area: 'offline' });
  }

  /**
   * Remove undefined values from an object recursively.
   * Preserve Date and Firestore sentinel values.
   */
  private cleanForFirestore<T = any>(obj: T): T {
    try {
      if (obj === null || obj === undefined) return obj;
      if (Array.isArray(obj)) return obj.map((v: any) => this.cleanForFirestore(v)) as any;
      if (obj instanceof Date) return obj as any;
      if (typeof obj !== 'object') return obj;
      const out: any = {};
      for (const [k, v] of Object.entries(obj as any)) {
        if (v === undefined) continue; // skip undefined
        // Keep serverTimestamp sentinel (it's an object without toJSON)
        if (v && typeof v === 'object' && !(v instanceof Date)) {
          out[k] = this.cleanForFirestore(v);
        } else {
          out[k] = v;
        }
      }
      return out as T;
    } catch (e) {
      return obj;
    }
  }
}
