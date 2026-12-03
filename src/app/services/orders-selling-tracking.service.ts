import { Injectable, inject } from '@angular/core';
import { environment } from '../../environments/environment';
import { Firestore, collection, query, where, Timestamp } from '@angular/fire/firestore';
import { getDocs, getDoc, getDocsFromServer, getDocFromServer, doc, setDoc, updateDoc, runTransaction, orderBy, limit, getAggregateFromServer, count, addDoc } from 'firebase/firestore';
import { toDateValue } from '../core/utils/date-utils';
import { OfflineDocumentService } from '../core/services/offline-document.service';
import { NetworkService } from '../core/services/network.service';
import { SqliteStorageService } from '../core/services/sqlite-storage.service';
import { OrdersSellingTrackingDoc } from '../interfaces/orders-selling-tracking.interface';
import { ProductService } from './product.service';
import { planFifoBatchDeductions } from './inventory-fifo.utils';
import { createInventorySaleLockId } from '../interfaces/inventory-sale-lock.interface';

@Injectable({ providedIn: 'root' })
export class OrdersSellingTrackingService {
  private readonly offlineDocService = inject(OfflineDocumentService);

  private createInventoryDocumentReference(collectionName: string, documentId?: string): any {
    return documentId
      ? doc(this.firestore, collectionName, documentId)
      : doc(collection(this.firestore, collectionName));
  }

  private createInventoryBatchQuery(productId: string, storeId: string): any {
    return query(
      collection(this.firestore, 'productInventory'),
      where('productId', '==', productId),
      where('storeId', '==', storeId)
    );
  }

  private async getInventoryBatchReferences(productId: string, storeId: string): Promise<Array<{ id: string; ref: any }>> {
    const snapshot = await getDocsFromServer(this.createInventoryBatchQuery(productId, storeId) as any);
    return snapshot.docs.map(batchDoc => ({ id: batchDoc.id, ref: batchDoc.ref }));
  }

  async validateOnlineCheckoutStock(
    companyId: string,
    storeId: string,
    items: Array<{
      productId: string;
      productCode?: string;
      productName?: string;
      quantity: number;
      isStockTracked?: boolean;
    }>,
    storeLabel: string = storeId
  ): Promise<string[]> {
    if (!this.networkService.isOnline()) {
      return [];
    }

    const quantitiesByProduct = new Map<string, { quantity: number; productCode?: string; productName?: string }>();
    for (const item of items) {
      if (item.isStockTracked !== true) continue;
      const current = quantitiesByProduct.get(item.productId);
      quantitiesByProduct.set(item.productId, {
        quantity: (current?.quantity || 0) + Math.max(0, Number(item.quantity || 0)),
        productCode: item.productCode || current?.productCode,
        productName: item.productName || current?.productName
      });
    }

    const errors: string[] = [];
    for (const [productId, item] of quantitiesByProduct) {
      const productRef = doc(this.firestore, 'products', productId);
      const [productSnapshot, batchesSnapshot] = await Promise.all([
        getDocFromServer(productRef as any),
        getDocsFromServer(this.createInventoryBatchQuery(productId, storeId) as any)
      ]);
      const product = productSnapshot.exists() ? productSnapshot.data() as any : null;
      const productCode = String(product?.productCode || item.productCode || item.productName || productId);
      if (!product) {
        errors.push(`${productCode}: product record not found in the online database. Payment was not processed.`);
        continue;
      }

      const activeBatches = batchesSnapshot.docs.filter(batchSnapshot => {
        const batch = batchSnapshot.data() as any;
        return String(batch.status || '').toLowerCase() === 'active';
      });
      const activeBatchQuantityInStore = activeBatches.reduce((total, batchSnapshot) => {
        const batch = batchSnapshot.data() as any;
        return total + Math.max(0, Number(batch.quantity || 0));
      }, 0);
      const activeBatchesForCompany = activeBatches.filter(batchSnapshot =>
        String((batchSnapshot.data() as any).companyId || '') === companyId
      );
      const activeBatchQuantity = activeBatchesForCompany.reduce((total, batchSnapshot) => {
        const batch = batchSnapshot.data() as any;
        return total + Math.max(0, Number(batch.quantity || 0));
      }, 0);
      const activeBatchesExcludedByCompany = activeBatches.length - activeBatchesForCompany.length;
      const pendingBatchDeductionQty = Math.max(0, Number(product.pendingBatchDeductionQty || 0));
      const availableBatchQuantity = Math.max(0, activeBatchQuantity - pendingBatchDeductionQty);
      const productTotalStock = Math.max(0, Number(product.totalStock || 0));
      const legacyStock = Number(product.stock || 0);
      const batchLookupNote = activeBatchQuantity === 0
        ? batchesSnapshot.docs.length === 0
          ? 'Firestore returned no batches for this product and store; verify the Firebase project, product ID, and store ID.'
          : `Firestore returned ${batchesSnapshot.docs.length} batch record(s); active quantity in this store was ${activeBatchQuantityInStore}` +
            (activeBatchesExcludedByCompany > 0
              ? `, but ${activeBatchesExcludedByCompany} active batch record(s) belong to a different company.`
              : ', with no active quantity matching this company.')
        : '';
      const mismatch = Math.abs(productTotalStock - availableBatchQuantity) > 1e-9;
      if (mismatch) {
        console.warn('Checkout stock summary differs from active FIFO batches:', {
          productCode,
          productId,
          storeId,
          storeLabel,
          productTotalStock,
          activeBatchQuantity,
          activeBatchQuantityInStore,
          activeBatchesExcludedByCompany,
          pendingBatchDeductionQty,
          availableBatchQuantity,
          legacyStock
        });
      }

      if (item.quantity > productTotalStock || item.quantity > availableBatchQuantity) {
        const legacyStockNote = legacyStock !== productTotalStock ? `; legacy stock field: ${legacyStock}` : '';
        errors.push(
          `${productCode}: insufficient stock for ${item.quantity} requested. Product total stock: ${productTotalStock}${legacyStockNote}; ` +
          `active FIFO batch stock in ${storeLabel}: ${activeBatchQuantity}; ` +
          `pending batch deductions: ${pendingBatchDeductionQty}; available batch stock: ${availableBatchQuantity}. ` +
          `${batchLookupNote ? `${batchLookupNote} ` : ''}` +
          `Manual stock reconciliation is required; no stock was changed and payment was not processed.`
        );
      }
    }

    return errors;
  }

  private runInventoryTransaction<T>(updateFunction: (transaction: any) => Promise<T>): Promise<T> {
    return runTransaction(this.firestore, updateFunction as any);
  }

  // Helper to remove undefined fields because Firestore rejects undefined values
  private sanitizeForFirestore(obj: any): any {
    const out: any = {};
    for (const k of Object.keys(obj || {})) {
      const v = obj[k];
      if (v !== undefined) {
        // For Date objects, keep them as-is so Firestore converts to Timestamp
        if (v instanceof Date) {
          out[k] = v;
        } else if (v && typeof v.toDate === 'function') {
          // Convert Firestore Timestamp to Date
          try { 
            out[k] = v.toDate(); 
          } catch (e) { 
            out[k] = v;
          }
        } else {
          out[k] = v;
        }
      }
    }
    return out;
  }

  // Format a Date as: "Month D, YYYY at h:mm:ss AM/PM UTC±H (epoch)"
  private formatDateForFirestore(d: Date): string {
    const months = [
      'January','February','March','April','May','June','July','August','September','October','November','December'
    ];
    const month = months[d.getUTCMonth()];
    const day = d.getUTCDate();
    const year = d.getUTCFullYear();

    // compute time in local offset (so it matches user's zone display like UTC+8)
    const tzOffsetMin = -d.getTimezoneOffset(); // minutes east of UTC
    const tzSign = tzOffsetMin >= 0 ? '+' : '-';
    const tzHours = Math.floor(Math.abs(tzOffsetMin) / 60);

    // time components in local time
    const hours = d.getHours();
    const minutes = d.getMinutes();
    const seconds = d.getSeconds();
    const ampm = hours >= 12 ? 'PM' : 'AM';
    const hour12 = ((hours + 11) % 12) + 1;

    const two = (n: number) => (n < 10 ? '0' + n : String(n));
    const timePart = `${hour12}:${two(minutes)}:${two(seconds)} ${ampm}`;
    const tzPart = `UTC${tzSign}${tzHours}`;
    const epoch = String(d.getTime());
    return `${month} ${day}, ${year} at ${timePart} ${tzPart} (${epoch})`;
  }
  constructor(
    private firestore: Firestore,
    private productService: ProductService,
    private networkService: NetworkService,
    private sqliteService: SqliteStorageService
  ) {
    this.offlineDocService.onDocumentSynced(async document => {
      if (document.collectionName !== 'ordersSellingTracking' ||
          String(document.data?.status || '').toLowerCase() !== 'completed' ||
          typeof document.data?.isStockTracked !== 'boolean') {
        return;
      }
      const orderId = String(document.data?.orderId || '');
      if (orderId) {
        const result = await this.processPendingInventoryForOrder(orderId);
        if (result.errors.length) {
          console.error(`Inventory sync left ${result.errors.length} sale line(s) pending for order ${orderId}:`, result.errors);
        }
      }
    });
  }

  async processPendingInventoryForOrder(orderId: string, options: { trackedOnly?: boolean } = {}): Promise<{
    processed: number;
    skipped: number;
    errors: Array<{ productId: string; productCode?: string; productName?: string; error: string }>;
  }> {
    if (!this.networkService.isOnline()) {
      throw new Error('Inventory sale processing requires connectivity');
    }

    const saleLinesQuery = query(
      collection(this.firestore, 'ordersSellingTracking'),
      where('orderId', '==', orderId)
    );
    const saleLinesSnapshot = await getDocs(saleLinesQuery as any);
    const pendingLines = saleLinesSnapshot.docs
      .map((saleLine, index) => ({
        id: saleLine.id,
        ref: saleLine.ref,
        data: saleLine.data() as any,
        itemIndex: Number((saleLine.data() as any).itemIndex ?? index)
      }))
      .filter(line =>
        String(line.data.status || '').toLowerCase() === 'completed' &&
        typeof line.data.isStockTracked === 'boolean' &&
        (!options.trackedOnly || line.data.isStockTracked === true)
      )
      .sort((left, right) => {
        const leftDate = left.data.createdAt?.toDate?.() ?? new Date(left.data.createdAt || 0);
        const rightDate = right.data.createdAt?.toDate?.() ?? new Date(right.data.createdAt || 0);
        const timeDifference = leftDate.getTime() - rightDate.getTime();
        return timeDifference || left.itemIndex - right.itemIndex;
      });

    let processed = 0;
    let skipped = 0;
    const errors: Array<{ productId: string; productCode?: string; productName?: string; error: string }> = [];
    const inventoryQuery = query(
      collection(this.firestore, 'inventoryTracking'),
      where('orderId', '==', orderId)
    );
    const inventorySnapshot = await getDocs(inventoryQuery as any);
    const inventoryRows = inventorySnapshot.docs.map(snapshot => snapshot.data() as any);

    for (const line of pendingLines) {
      const productId = String(line.data.productId || '');
      const cachedProduct = this.productService.getProduct(productId);
      const productCode = String(line.data.productCode || cachedProduct?.productCode || '');
      const productName = String(line.data.productName || cachedProduct?.productName || '');
      if (line.data.isStockTracked === true) {
        const ledgerQuantity = this.getLedgerQuantityForSaleLine(inventoryRows, line);
        const saleQuantity = Math.max(0, Number(line.data.quantity || 0));
        if (ledgerQuantity >= saleQuantity) {
          skipped++;
          continue;
        }
        if (ledgerQuantity > 0) {
          errors.push({
            productId,
            productCode,
            productName,
            error: `Inventory ledger contains ${ledgerQuantity} of ${saleQuantity} units; refusing to deduct the sale line again.`
          });
          continue;
        }
      }

      const result = await this.logSaleAndAdjustStockAtomic({
        companyId: String(line.data.companyId || ''),
        storeId: String(line.data.storeId || ''),
        orderId,
        status: 'completed',
        invoiceNumber: String(line.data.invoiceNumber || ''),
        customerId: String(line.data.customerId || ''),
        cashierId: String(line.data.cashierId || line.data.createdBy || 'system'),
        cashierEmail: line.data.cashierEmail,
        cashierName: line.data.cashierName
      }, [{
        productId,
        itemCode: String(line.data.itemCode || ''),
        productCode,
        productName,
        quantity: Number(line.data.quantity || 0),
        unitPrice: Number(line.data.price || 0),
        lineTotal: Number(line.data.total || 0),
        costPrice: Number(line.data.cost || 0),
        skuId: String(line.data.skuId || ''),
        tags: Array.isArray(line.data.tags) ? line.data.tags : [],
        tagLabels: Array.isArray(line.data.tagLabels) ? line.data.tagLabels : [],
        discount: Number(line.data.discount || 0),
        discountType: line.data.discountType,
        vat: Number(line.data.vat || 0),
        isVatExempt: line.data.isVatExempt === true,
        batchNumber: Number(line.data.batchNumber || 1),
        isStockTracked: line.data.isStockTracked === true
      }], {
        ref: line.ref,
        id: line.id,
        data: line.data,
        itemIndex: line.itemIndex
      });

      if (result.success && result.adjusted === 0) {
        skipped++;
      } else if (result.success) {
        processed++;
      } else {
        errors.push({
          productId,
          productCode,
          productName,
          error: result.errors.map(entry => entry.error instanceof Error ? entry.error.message : String(entry.error)).join('; ')
        });
      }
    }

    if (!errors.length) {
      await setDoc(doc(this.firestore, 'orders', orderId), {
        inventoryStatus: 'applied',
        inventoryProcessedAt: new Date(),
        inventoryLastError: null
      } as any, { merge: true } as any);
    }

    return { processed, skipped, errors };
  }

  private getLedgerQuantityForSaleLine(
    inventoryRows: ReadonlyArray<Record<string, any>>,
    line: { id: string; itemIndex: number; data: Record<string, any> }
  ): number {
    return inventoryRows
      .filter(row =>
        String(row['eventType'] || '').toLowerCase() === 'completed' &&
        String(row['storeId'] || '') === String(line.data['storeId'] || '') &&
        String(row['productId'] || '') === String(line.data['productId'] || '') &&
        (
          row['saleTrackingId'] === line.id ||
          (!row['saleTrackingId'] &&
            Number(row['saleLineIndex']) === line.itemIndex &&
            String(row['itemCode'] || '') === String(line.data['itemCode'] || ''))
        )
      )
      .reduce((total, row) => {
        const quantity = Number(row['quantity']);
        return total + (Number.isFinite(quantity) && quantity > 0 ? quantity : 0);
      }, 0);
  }

  private async hasTrackingStatus(orderId: string, status: string): Promise<boolean> {
    const q = query(
      collection(this.firestore, 'ordersSellingTracking'),
      where('orderId', '==', orderId),
      where('status', '==', status)
    );
    const snaps = await getDocs(q as any);
    if (!snaps.empty) return true;

    const pending = await this.offlineDocService.getPendingDocuments();
    return pending.some(pd =>
      pd.collectionName === 'ordersSellingTracking' &&
      pd.data?.orderId === orderId &&
      String(pd.data?.status || '').toLowerCase() === status
    );
  }

  /**
  * Mark all active ordersSellingTracking docs for a given orderId to 'completed'.
   * Will attempt an online write that preserves the original createdAt as updatedAt when possible
   * so that updatedAt matches createdAt instead of being a serverTimestamp sentinel map.
   */
  async markOrderTrackingCompleted(orderId: string, completedBy?: string): Promise<{ updated: number; errors: any[] }> {
    const errors: any[] = [];
    let updated = 0;

    if (!this.networkService.isOnline()) {
      try {
        const pending = await this.offlineDocService.getPendingDocuments();
        for (const document of pending) {
          if (document.collectionName !== 'ordersSellingTracking' ||
              document.data?.orderId !== orderId ||
              String(document.data?.status || '').toLowerCase() !== 'open') {
            continue;
          }
          await this.offlineDocService.updateDocument('ordersSellingTracking', document.id, {
            status: 'completed',
            updatedBy: completedBy || document.data.createdBy || 'system'
          });
          updated++;
        }
      } catch (error) {
        errors.push({ id: 'offline-pending', error });
      }
      return { updated, errors };
    }

    try {
      const q = query(collection(this.firestore, 'ordersSellingTracking'), where('orderId', '==', orderId), where('status', '==', 'open'));
      const snaps = await getDocs(q as any);
      for (const s of snaps.docs) {
        const id = s.id;
        const data: any = s.data() || {};
        const createdAt = data.createdAt;
        const updates: any = {
          status: 'completed',
          updatedBy: completedBy || data.createdBy || 'system'
        };

        try {
          // Always use Firestore directly for automatic offline sync
          if (createdAt instanceof Date || typeof createdAt === 'string' || typeof createdAt === 'number') {
            updates.updatedAt = createdAt;
          }
          const ref = doc(this.firestore, 'ordersSellingTracking', id);
          // Use setDoc with merge - Firestore offline persistence will handle sync
          await setDoc(ref as any, updates as any, { merge: true } as any);
          updated++;
        } catch (e) {
          console.warn('⚠️ Update failed, Firestore will retry when online:', e);
          errors.push({ id, error: e });
        }
      }
    } catch (e) {
      errors.push({ id: 'query', error: e });
    }

    // ALSO: update any pending offline queued tracking documents so local UI reflects the completed status immediately.
    try {
      const pending = await this.offlineDocService.getPendingDocuments();
      for (const pd of pending) {
        try {
          if (pd.collectionName === 'ordersSellingTracking' && pd.data && pd.data.orderId === orderId && String(pd.data.status || '').toLowerCase() === 'open') {
            // Update the pending offline document to completed locally (this uses updateDocument which will update the pending queue)
            await this.offlineDocService.updateDocument('ordersSellingTracking', pd.id, { status: 'completed', updatedBy: completedBy || pd.data.createdBy || 'system' });
            updated++;
          }
        } catch (e) {
          errors.push({ id: pd.id, error: e });
        }
      }
    } catch (e) {
      // Non-fatal: log and continue
      errors.push({ id: 'pending-check', error: e });
    }

    // Ensure updatedAt matches createdAt for any docs that still have serverTimestamp sentinels
    try {
      await this.alignUpdatedAtToCreatedAtForOrder(orderId);
    } catch (e) {
      // non-fatal
      console.warn('markOrderTrackingCompleted: alignUpdatedAtToCreatedAtForOrder failed', e);
    }

    return { updated, errors };
  }

  /**
   * Align updatedAt to createdAt for all tracking docs of an order when updatedAt is a serverTimestamp sentinel
   * or missing. This will perform an online setDoc merge when online, otherwise it will queue an update.
   */
  private async alignUpdatedAtToCreatedAtForOrder(orderId: string): Promise<void> {
    try {
      const q = query(collection(this.firestore, 'ordersSellingTracking'), where('orderId', '==', orderId));
      const snaps = await getDocs(q as any);
      for (const s of snaps.docs) {
        const data: any = s.data() || {};
        const createdAt = data.createdAt;
        const updatedAt = data.updatedAt;

        // Normalize createdAt to Date
        let createdDate: Date | null = null;
        if (!createdAt) continue;
        if (typeof createdAt.toDate === 'function') createdDate = createdAt.toDate();
        else if (createdAt instanceof Date) createdDate = createdAt as Date;
        else createdDate = new Date(createdAt);
        if (!createdDate) continue;

        // Detect serverTimestamp sentinel (Firestore represents it as a map with _methodName)
        const isServerTimestamp = updatedAt && typeof updatedAt === 'object' && (updatedAt._methodName === 'serverTimestamp' || updatedAt._methodName === 'ServerTimestamp');

        if (!updatedAt || isServerTimestamp) {
          try {
            if (this.networkService.isOnline()) {
              const ref = doc(this.firestore, 'ordersSellingTracking', s.id);
              await setDoc(ref as any, { updatedAt: createdDate }, { merge: true } as any);
            } else {
              // Queue update for later sync; offline update will set updatedAt when synced.
              await this.offlineDocService.updateDocument('ordersSellingTracking', s.id, { updatedAt: createdDate as any });
            }
          } catch (e) {
            console.warn('alignUpdatedAtToCreatedAtForOrder: failed to set updatedAt for', s.id, e);
          }
        }
      }
    } catch (e) {
      console.error('alignUpdatedAtToCreatedAtForOrder failed', e);
    }
  }

  /**
   * Create a new ordersSellingTracking doc for a given orderId with 'cancelled' status.
   * This creates NEW documents (like returned/refunded/damaged) for audit trail tracking.
   * Allows deducting cancelled amounts from completed sales.
   */
  async markOrderTrackingCancelled(orderId: string, cancelledBy?: string, reason?: string): Promise<{ created: number; errors: any[]; createdIds?: string[] }> {
    const errors: any[] = [];
    let created = 0;
    const createdIds: string[] = [];
    const existingKeys = new Set<string>();
    const getCancelledEventKey = (data: any) => `${String(data.invoiceNumber || orderId).trim()}|cancelled|${String(data.itemCode || data.productCode || data.productId || data.itemIndex || '').trim()}`;
    console.log('[Tracking][cancelled] start', { orderId, cancelledBy, reason });

    try {
      // Find all tracking docs for this order
      const q = query(collection(this.firestore, 'ordersSellingTracking'), where('orderId', '==', orderId));
      const snaps = await getDocs(q as any);
      console.log('[Tracking][cancelled] source rows', { orderId, count: snaps.docs.length });
      snaps.docs.forEach((snap: any) => {
        const data = snap.data() || {};
        if (String(data.status || '').toLowerCase() === 'cancelled') existingKeys.add(getCancelledEventKey(data));
      });

      console.log(`markOrderTrackingCancelled: order ${orderId} found ${snaps.docs.length} tracking docs`);

      for (const s of snaps.docs) {
        const data = s.data() as any;
        const status = data?.status || '';
        console.log(`markOrderTrackingCancelled: doc=${s.id} status=${status}`);

        // Skip if already cancelled (avoid duplicates)
        if (status === 'cancelled') {
          console.log('[Tracking][cancelled] skip existing row', { orderId, invoiceNumber: data.invoiceNumber, status, trackingId: s.id });
          continue;
        }
        const eventKey = getCancelledEventKey(data);
        if (existingKeys.has(eventKey)) continue;

        try {
          const baseDoc = { ...data };
          const colRef = collection(this.firestore, 'ordersSellingTracking');

          // Try online first
          if (this.networkService.isOnline()) {
            const ref = doc(colRef as any);
            const cancelledDocData = this.sanitizeForFirestore({
              ...baseDoc,
              status: 'cancelled',
              itemCode: data.itemCode || data.productCode || undefined,
              createdBy: cancelledBy || baseDoc.createdBy || 'system',
              updatedBy: cancelledBy || baseDoc.createdBy || 'system',
              createdAt: new Date(),
              updatedAt: new Date(),
              reason: reason
            });
            await setDoc(ref as any, cancelledDocData as any);
            console.log(`markOrderTrackingCancelled: created cancelled doc online for tracking=${s.id} -> newId=${ref.id}`);
            created++;
            createdIds.push(ref.id);
            existingKeys.add(eventKey);
            console.log('[Tracking][cancelled] created online', { orderId, invoiceNumber: cancelledDocData.invoiceNumber, status: 'cancelled', sourceId: s.id, trackingId: ref.id });

          } else {
            // Offline: queue the document
            const cancelledDocData = this.sanitizeForFirestore({
              ...baseDoc,
              status: 'cancelled',
              itemCode: data.itemCode || data.productCode || undefined,
              createdBy: cancelledBy || baseDoc.createdBy || 'system',
              updatedBy: cancelledBy || baseDoc.createdBy || 'system',
              createdAt: new Date(),
              updatedAt: new Date(),
              reason: reason
            });
            const tentativeId = await this.offlineDocService.createDocument('ordersSellingTracking', cancelledDocData);
            console.log(`markOrderTrackingCancelled: queueing offline cancelled doc for tracking=${s.id} -> tentativeId=${tentativeId}`);
            created++;
            createdIds.push(tentativeId);
            existingKeys.add(eventKey);
            console.log('[Tracking][cancelled] queued offline', { orderId, invoiceNumber: cancelledDocData.invoiceNumber, status: 'cancelled', sourceId: s.id, trackingId: tentativeId });
          }
        } catch (e) {
          console.error(`markOrderTrackingCancelled: error creating cancelled doc for tracking=${s.id}`, e);
          errors.push({ id: s.id, error: e });
        }
      }
    } catch (e) {
      console.error('markOrderTrackingCancelled: query failed', e);
      errors.push({ id: 'query', error: e });
    }

    console.log('[Tracking][cancelled] complete', { orderId, created, errors: errors.length });
    return { created, errors, createdIds };
  }

  async markOrderTrackingReturned(orderId: string, returnedBy?: string, reason?: string): Promise<{ updated: number; errors: any[] }> {
  const errors: any[] = [];
  let updated = 0;
    const existingKeys = new Set<string>();
    const getReturnedEventKey = (data: any) => {
      const invoiceNumber = String(data.invoiceNumber || orderId).trim();
      const itemCode = String(data.itemCode || data.productCode || data.productId || data.itemIndex || '').trim();
      return `${invoiceNumber}|returned|${itemCode}`;
    };
  console.log('[Tracking][returned] start', { orderId, returnedBy, reason });
  try {
    const q = query(collection(this.firestore, 'ordersSellingTracking'), where('orderId', '==', orderId));
    const snaps = await getDocs(q as any);
      console.log('[Tracking][returned] source rows', { orderId, count: snaps.docs.length });
      snaps.docs.forEach((snap: any) => {
        const data = snap.data() || {};
        if (String(data.status || '').toLowerCase() === 'returned') {
          existingKeys.add(getReturnedEventKey(data));
        }
      });
    for (const s of snaps.docs) {
      const id = s.id;
      const data: any = s.data() || {};
      const product = this.productService.getProduct(data.productId);
      // If already returned, skip
      if (data.status === 'returned') {
        console.log('[Tracking][returned] skip existing row', { orderId, invoiceNumber: data.invoiceNumber, status: data.status, trackingId: id });
        continue;
      }
        const eventKey = getReturnedEventKey(data);
        if (existingKeys.has(eventKey)) {
          console.log('[Tracking][returned] skip duplicate invoice/status/itemCode', { orderId, invoiceNumber: data.invoiceNumber, status: 'returned', itemCode: data.itemCode, trackingId: id, eventKey });
          continue;
        }

      // Build a copy of the existing record but mark it as 'returned'.
      const onlineCreatedAt = new Date();
      const offlineCreatedAt = new Date();

      const newDoc: any = {
        companyId: data.companyId || undefined,
        storeId: data.storeId || undefined,
        orderId: data.orderId || orderId,
        invoiceNumber: data.invoiceNumber || undefined,
        customerId: data.customerId || undefined,
        itemCode: data.itemCode || data.productCode || undefined,
        batchNumber: data.batchNumber || 1,
        itemIndex: data.itemIndex ?? 0,
        orderDetailsId: data.orderDetailsId || undefined,
        productId: data.productId,
        productName: data.productName,
        productCode: data.productCode || product?.productCode,
        skuId: data.skuId || product?.skuId,
        price: data.price,
        quantity: data.quantity,
        total: data.total,
        uid: returnedBy || data.uid || data.createdBy || undefined,
        cashierId: data.cashierId || data.createdBy || undefined,
        status: 'returned',
        createdAt: this.networkService.isOnline() ? onlineCreatedAt : offlineCreatedAt,
        createdBy: returnedBy || data.updatedBy || data.createdBy || 'system',
        updatedAt: this.networkService.isOnline() ? onlineCreatedAt : offlineCreatedAt,
        updatedBy: returnedBy || data.updatedBy || data.createdBy || 'system',
        version: environment.version
      };
      if (reason) newDoc.updateReason = reason;
      

      try {
        const colRef = collection(this.firestore, 'ordersSellingTracking');
        const ref = doc(colRef as any);
        const payload = this.sanitizeForFirestore(newDoc);
        console.log(`markOrderTrackingReturned: creating returned copy for tracking=${id} -> newId=${ref.id}`);
        // Use Firestore directly for automatic offline sync
        await setDoc(ref as any, payload as any);
        updated++;
        existingKeys.add(eventKey);
        console.log('[Tracking][returned] created online', { orderId, invoiceNumber: newDoc.invoiceNumber, status: newDoc.status, itemCode: newDoc.itemCode, sourceId: id, trackingId: ref.id, eventKey });
      } catch (e) {
        console.error(`markOrderTrackingReturned: failed to create returned copy for ${id}`, e);
        console.warn('⚠️ Firestore will retry automatically when connection is restored');
        const errMsg = (e && (e as any).message) ? (e as any).message : String(e);
        errors.push({ id, error: errMsg });
      }
    }
  } catch (e) {
    errors.push({ id: 'query', error: e });
  }

  // ALSO update any pending offline queued tracking documents so local UI reflects the returned status immediately.
  try {
    const pending = await this.offlineDocService.getPendingDocuments();
    for (const pd of pending) {
      try {
        if (
          pd.collectionName === 'ordersSellingTracking' &&
          pd.data &&
          pd.data.orderId === orderId &&
          pd.data.status !== 'returned'
        ) {
          const eventKey = getReturnedEventKey(pd.data);
          if (existingKeys.has(eventKey)) continue;
          const upd: any = { status: 'returned', updatedBy: returnedBy || pd.data.createdBy || 'system' };
          if (reason) upd.updateReason = reason;
          await this.offlineDocService.updateDocument('ordersSellingTracking', pd.id, upd);
          updated++;
          existingKeys.add(eventKey);
        }
      } catch (e) {
        errors.push({ id: pd.id, error: e });
      }
    }
  } catch (e) {
    errors.push({ id: 'pending-check', error: e });
  }

  console.log('[Tracking][returned] complete', { orderId, updated, errors: errors.length });
  return { updated, errors };
}
async markOrderTrackingRefunded(orderId: string, refundedBy?: string, reason?: string): Promise<{ created: number; errors: any[]; createdIds?: string[] }> {
  const errors: any[] = [];
  let created = 0;
  const createdIds: string[] = [];
  const existingKeys = new Set<string>();
  const getRefundedEventKey = (data: any) => `${String(data.invoiceNumber || orderId).trim()}|refunded|${String(data.itemCode || data.productCode || data.productId || data.itemIndex || '').trim()}`;
  console.log('[Tracking][refunded] start', { orderId, refundedBy, reason });
  try {
    // Fetch all tracking rows for the order and filter returned ones locally
    const q = query(collection(this.firestore, 'ordersSellingTracking'), where('orderId', '==', orderId));
    const snaps = await getDocs(q as any);
    console.log('[Tracking][refunded] source rows', { orderId, count: snaps.docs.length });
    snaps.docs.forEach((snap: any) => {
      const data = snap.data() || {};
      if (String(data.status || '').toLowerCase() === 'refunded') {
        existingKeys.add(getRefundedEventKey(data));
      }
    });
    const hasReturnedRows = snaps.docs.some((snap: any) => {
      const status = String(snap.data()?.status || '').toLowerCase();
      return status === 'returned' || status === 'return';
    });

    for (const s of snaps.docs) {
      const data: any = s.data() || {};
      const status = (data.status || '').toString().toLowerCase();
      console.log(`markOrderTrackingRefunded: found ${snaps.docs.length} tracking docs for order ${orderId}`);
      console.log(`markOrderTrackingRefunded: doc=${s.id} status=${status}`);
      const isRefundSource = hasReturnedRows
        ? status === 'returned' || status === 'return'
        : status === 'completed' || status === 'open';
      if (!isRefundSource) {
        console.log('[Tracking][refunded] skip non-source row', { orderId, invoiceNumber: data.invoiceNumber, trackingId: s.id, status });
        continue;
      }
      const eventKey = getRefundedEventKey(data);
      if (existingKeys.has(eventKey)) {
        console.log('[Tracking][refunded] skip duplicate invoice/status', { orderId, invoiceNumber: data.invoiceNumber, status: 'refunded', trackingId: s.id, eventKey });
        continue;
      }
      const product = this.productService.getProduct(data.productId);

      // Prepare timestamps appropriate for online vs offline storage
          const onlineCreatedAt = new Date();
      const offlineCreatedAt = new Date();

      // Build a clean refund record (avoid copying internal metadata like doc id)
      const newDoc: any = {
        companyId: data.companyId || undefined,
        storeId: data.storeId || undefined,
        orderId: data.orderId || orderId,
        invoiceNumber: data.invoiceNumber || undefined,
        customerId: data.customerId || undefined,
        itemCode: data.itemCode || data.productCode || undefined,
        batchNumber: data.batchNumber || 1,
        itemIndex: data.itemIndex ?? 0,
        orderDetailsId: data.orderDetailsId || undefined,
        productId: data.productId,
        productName: data.productName,
        productCode: data.productCode || product?.productCode,
        skuId: data.skuId || product?.skuId,
        price: data.price,
        quantity: data.quantity,
        total: data.total,
        uid: data.uid || data.createdBy || undefined,
        cashierId: data.cashierId || data.createdBy || undefined,
        status: 'refunded',
        createdAt: this.networkService.isOnline() ? onlineCreatedAt : offlineCreatedAt,
        createdBy: refundedBy || data.updatedBy || data.createdBy || 'system',
        updatedAt: this.networkService.isOnline() ? onlineCreatedAt : offlineCreatedAt,
        updatedBy: refundedBy || data.updatedBy || data.createdBy || 'system',
        version: environment.version
      };
      if (reason) newDoc.updateReason = reason;
      

      try {
        if (navigator.onLine) {
          // Create a brand new doc with auto-generated ID using collection ref
          const colRef = collection(this.firestore, 'ordersSellingTracking');
          const ref = doc(colRef as any);
          console.log(`markOrderTrackingRefunded: creating refunded doc online for tracking=${s.id} -> tentativeId=${ref.id}`);
          const payload = this.sanitizeForFirestore(newDoc);
          await setDoc(ref as any, payload as any);
          createdIds.push(ref.id);
          created++;
          existingKeys.add(eventKey);
          console.log('[Tracking][refunded] created online', { orderId, invoiceNumber: newDoc.invoiceNumber, status: newDoc.status, sourceId: s.id, trackingId: ref.id, eventKey });
          console.log(`markOrderTrackingRefunded: success created=${created}, pushed id=${ref.id}`);
        } else {
          // Offline mode: create a new pending doc (use concrete dates)
          console.log(`markOrderTrackingRefunded: queuing offline refunded doc for tracking=${s.id}`);
          const payload = this.sanitizeForFirestore(newDoc);
          await this.offlineDocService.createDocument('ordersSellingTracking', payload as any);
          created++;
          console.log(`markOrderTrackingRefunded: offline queued created=${created}`);
        }
      } catch (e) {
        console.error(`markOrderTrackingRefunded: error creating refunded doc for tracking=${s.id}`, e);
        const errMsg = (e && (e as any).message) ? (e as any).message : String(e);
        errors.push({ id: s.id, error: errMsg });
      }
    }
  } catch (e) {
    errors.push({ id: 'query', error: e });
  }

  // ALSO handle any pending offline queued tracking documents
  try {
    const pending = await this.offlineDocService.getPendingDocuments();
    console.log(`Refund check: found ${pending.length} pending offline docs`);
    for (const pd of pending) {
      try {
        if (
          pd.collectionName === 'ordersSellingTracking' &&
          pd.data &&
          pd.data.orderId === orderId &&
          pd.data.status === 'returned'
        ) {
          const eventKey = getRefundedEventKey(pd.data);
          if (existingKeys.has(eventKey)) continue;
          const newDoc: any = {
            companyId: pd.data.companyId || undefined,
            storeId: pd.data.storeId || undefined,
            orderId: pd.data.orderId || orderId,
            invoiceNumber: pd.data.invoiceNumber || undefined,
            customerId: pd.data.customerId || undefined,
            itemCode: pd.data.itemCode || pd.data.productCode || undefined,
            batchNumber: pd.data.batchNumber || 1,
            itemIndex: pd.data.itemIndex ?? 0,
            orderDetailsId: pd.data.orderDetailsId || undefined,
            productId: pd.data.productId,
            productName: pd.data.productName,
            productCode: pd.data.productCode || (this.productService.getProduct(pd.data.productId)?.productCode),
            skuId: pd.data.skuId || (this.productService.getProduct(pd.data.productId)?.skuId),
            price: pd.data.price,
            quantity: pd.data.quantity,
            total: pd.data.total,
            uid: pd.data.uid || pd.data.createdBy || undefined,
            cashierId: pd.data.cashierId || pd.data.createdBy || undefined,
            status: 'refunded',
            createdAt: new Date(),
            createdBy: refundedBy || pd.data.createdBy || 'system',
            updatedAt: new Date(),
            updatedBy: refundedBy || pd.data.createdBy || 'system',
          };
          const payload = this.sanitizeForFirestore(newDoc);
          console.log(`Offline: creating NEW refunded doc for pending ${pd.id}, productId=${pd.data.productId}, qty=${pd.data.quantity}`);
          await this.offlineDocService.createDocument('ordersSellingTracking', payload);
          created++;
          existingKeys.add(eventKey);
        }
      } catch (e) {
        console.error(`Failed to create refunded doc for pending ${pd.id}`, e);
        errors.push({ id: pd.id, error: e });
      }
    }
  } catch (e) {
    console.error(`Refund pending-check failed for order ${orderId}`, e);
    errors.push({ id: 'pending-check', error: e });
  }

  console.log(`Refund process completed for order ${orderId}: created=${created}, errors=${errors.length}`);
  console.log('[Tracking][refunded] complete', { orderId, created, errors: errors.length });
  return { created, errors, createdIds };
}

/**
 * Create a tracking record (partial or full) based on an existing tracking doc id.
 * `newStatus` may be 'partial_return'|'partial_refund'|'partial_damage' or
 * 'returned'|'refunded'|'damaged'. This method creates a new tracking doc and
 * for damage statuses applies inventory deductions for the given quantity.
 */
async createPartialTrackingFromDoc(trackingId: string, newStatus: string, qty: number, createdBy?: string): Promise<{ created: number; errors: any[] }> {
  const errors: any[] = [];
  let created = 0;
  try {
    const ref = doc(this.firestore, 'ordersSellingTracking', trackingId);
    const snap: any = await getDoc(ref as any);
    let data: any = null;
    if (snap && snap.exists && snap.exists()) {
      data = snap.data() || {};
    } else {
      // Try pending offline docs as fallback
      try {
        const pending = await this.offlineDocService.getPendingDocuments();
        const pd = pending.find((p: any) => p.collectionName === 'ordersSellingTracking' && (p.id === trackingId || p.data?.id === trackingId));
        if (pd && pd.data) data = pd.data;
      } catch (e) {
        // ignore
      }
    }

    if (!data) {
      errors.push({ id: trackingId, error: 'Source tracking document not found' });
      return { created, errors };
    }

    const onlineCreatedAt = new Date();
    const offlineCreatedAt = new Date();

    const unitPrice = Number(data.price || 0);
    const origQty = Number(data.quantity || 0) || 1;
    const discountTotal = Number(data.discount || 0) || 0;
    const vatTotal = Number(data.vat || 0) || 0;

    const perUnitDiscount = origQty ? (discountTotal / origQty) : 0;
    const perUnitVat = origQty ? (vatTotal / origQty) : 0;

    const newDiscount = perUnitDiscount * qty;
    const newVat = perUnitVat * qty;
    const total = Math.max(0, unitPrice * qty - newDiscount - newVat);

    const newDoc: any = {
      companyId: data.companyId || undefined,
      storeId: data.storeId || undefined,
      orderId: data.orderId || undefined,
      batchNumber: data.batchNumber || 1,
      itemIndex: data.itemIndex ?? 0,
      orderDetailsId: data.orderDetailsId || undefined,
      productId: data.productId,
      productName: data.productName,
      price: unitPrice,
      quantity: qty,
      total,
      discount: newDiscount,
      vat: newVat,
      uid: data.uid || data.createdBy || undefined,
      cashierId: data.cashierId || data.createdBy || undefined,
      status: newStatus,
      createdAt: this.networkService.isOnline() ? onlineCreatedAt : offlineCreatedAt,
      createdBy: createdBy || data.updatedBy || data.createdBy || 'system',
      updatedAt: this.networkService.isOnline() ? onlineCreatedAt : offlineCreatedAt,
      updatedBy: createdBy || data.updatedBy || data.createdBy || 'system',
      version: environment.version
    };

    const newStatusLower = (newStatus || '').toString().toLowerCase();
    const isDamage = newStatusLower.includes('damage');

    if (this.networkService.isOnline()) {
      const colRef = collection(this.firestore, 'ordersSellingTracking');
      const newRef = doc(colRef as any);
      const payload = this.sanitizeForFirestore(newDoc);
      await setDoc(newRef as any, payload as any);
      created++;

      // If damage (partial or full), deduct inventory for the qty
      if (isDamage) {
        try {
          const productId = data.productId;
          const dedQty = qty;
          if (productId && dedQty > 0) {
            const batchQ = query(
              collection(this.firestore, 'productInventory'),
              where('productId', '==', productId),
              orderBy('receivedAt', 'desc'),
              limit(10)
            );
            let batchSnaps: any = null;
            let latestBatch: any = null;
            try {
              batchSnaps = await getDocs(batchQ as any);
              if (batchSnaps && !batchSnaps.empty) {
                for (const b of batchSnaps.docs) {
                  const bd: any = b.data() || {};
                  if ((bd.status || 'active').toString().toLowerCase() === 'active') {
                    latestBatch = b;
                    break;
                  }
                }
                if (!latestBatch) latestBatch = batchSnaps.docs[0];
              }
            } catch (queryErr) {
              try {
                const fallbackQ = query(
                  collection(this.firestore, 'productInventory'),
                  where('productId', '==', productId),
                  limit(10)
                );
                const fallbackSnaps = await getDocs(fallbackQ as any);
                if (fallbackSnaps && !fallbackSnaps.empty) {
                  const docs = fallbackSnaps.docs.slice().sort((a: any, b: any) => {
                    const ad = (a.data()?.receivedAt as any) || new Date(0);
                    const bd = (b.data()?.receivedAt as any) || new Date(0);
                    const at = ad instanceof Date ? ad.getTime() : (typeof ad === 'number' ? ad : new Date(ad).getTime());
                    const bt = bd instanceof Date ? bd.getTime() : (typeof bd === 'number' ? bd : new Date(bd).getTime());
                    return bt - at;
                  });
                  for (const b of docs) {
                    const bd: any = b.data() || {};
                    if ((bd.status || 'active').toString().toLowerCase() === 'active') {
                      latestBatch = b;
                      break;
                    }
                  }
                  if (!latestBatch) latestBatch = docs[0];
                }
              } catch (fbErr) {
                console.warn('createPartialTrackingFromDoc: fallback batch query failed', fbErr);
              }
            }

            await runTransaction(this.firestore, async (transaction) => {
              const productRef = doc(this.firestore, 'products', productId);
              const productSnap = await transaction.get(productRef as any);
              if (!productSnap.exists()) throw new Error(`Product ${productId} not found`);

              let batchRef: any = null;
              let batchSnap: any = null;
              let batchData: any = null;
              if (latestBatch) {
                batchRef = doc(this.firestore, 'productInventory', latestBatch.id as any);
                batchSnap = await transaction.get(batchRef as any);
                if (!batchSnap.exists()) throw new Error(`Batch ${latestBatch.id} not found`);
                batchData = batchSnap.data();
              }

              const prodData: any = productSnap.data();
              const currentTotal = Number(prodData.totalStock || 0);
              const newTotal = Math.max(0, currentTotal - dedQty);
              transaction.update(productRef as any, { totalStock: newTotal, lastUpdated: new Date(), updatedAt: new Date(), updatedBy: createdBy || 'system' } as any);

              if (batchSnap && batchData) {
                const currentQty = Number(batchData.quantity || 0);
                const newBatchQty = Math.max(0, currentQty - dedQty);
                const updateData: any = {
                  quantity: newBatchQty,
                  totalDeducted: (batchData.totalDeducted || 0) + dedQty,
                  updatedAt: new Date(),
                  status: newBatchQty === 0 ? 'inactive' : batchData.status
                };
                transaction.update(batchRef as any, updateData);
                
                const dedRecord = {
                  productId,
                  itemCode: data.itemCode || '',
                  batchId: batchData.batchId || null,
                  quantity: dedQty,
                  totalStock: prodData?.totalStock || 0,  // Capture product's totalStock at deduction time
                  deductedAt: new Date(),
                  createdAt: new Date(),
                  note: 'DAMAGED - client',
                  deductedBy: createdBy || null,
                  orderId: data.orderId
                };
                const dedRef = doc(collection(this.firestore, 'inventoryTracking'));
                const sanitizedDedRecord = this.sanitizeForFirestore(dedRecord);
                transaction.set(dedRef, sanitizedDedRecord as any);
              } else {
                const dedRecord = {
                  eventType: 'damage' as const,
                  productId,
                  itemCode: data.itemCode || '',
                  batchId: null,
                  quantity: dedQty,
                  totalStock: prodData?.totalStock || 0,  // Capture product's totalStock at deduction time
                  deductedAt: new Date(),
                  createdAt: new Date(),
                  note: 'DAMAGED - no-batch',
                  deductedBy: createdBy || null,
                  orderId: data.orderId
                };
                const dedRef = doc(collection(this.firestore, 'inventoryTracking'));
                const sanitizedDedRecord = this.sanitizeForFirestore(dedRecord);
                transaction.set(dedRef, sanitizedDedRecord as any);
              }
            });
          }
        } catch (invErr) {
          errors.push({ id: newRef ? newRef.id : null, error: invErr });
        }
      }
    } else {
      const payload = this.sanitizeForFirestore(newDoc);
      await this.offlineDocService.createDocument('ordersSellingTracking', payload as any);
      created++;
      if (isDamage) {
        try {
          // optimistic update locally
          const productId = data.productId;
          const dedQty = qty;
          if (productId && dedQty > 0) {
            const product = this.productService.getProduct(productId);
            const current = product?.totalStock ?? 0;
            const newTotal = Math.max(0, current - dedQty);
            await this.productService.updateProduct(productId, { totalStock: newTotal, lastUpdated: new Date() } as any);
          }
        } catch (localErr) {
          // ignore optimistic failure
        }
      }
    }
  } catch (e) {
    errors.push({ id: trackingId, error: e });
  }

  return { created, errors };
}

/**
 * Create 'damaged' tracking records based on existing returned rows.
 * This does NOT modify the original docs; it creates new docs with status 'damaged'.
 */
async markOrderTrackingDamaged(orderId: string, damagedBy?: string, reason?: string): Promise<{ created: number; errors: any[]; createdIds?: string[] }> {
  const errors: any[] = [];
  let created = 0;
  const createdIds: string[] = [];
  const existingKeys = new Set<string>();
  const getDamagedEventKey = (data: any) => `${String(data.invoiceNumber || orderId).trim()}|damaged|${String(data.itemCode || data.productCode || data.productId || data.itemIndex || '').trim()}`;
  console.log('[Tracking][damaged] start', { orderId, damagedBy, reason });
  try {
    const q = query(collection(this.firestore, 'ordersSellingTracking'), where('orderId', '==', orderId));
    const snaps = await getDocs(q as any);
    console.log('[Tracking][damaged] source rows', { orderId, count: snaps.docs.length });
    snaps.docs.forEach((snap: any) => {
      const data = snap.data() || {};
      if (String(data.status || '').toLowerCase() === 'damaged') existingKeys.add(getDamagedEventKey(data));
    });
    const hasReturnedRows = snaps.docs.some((snap: any) => {
      const status = String(snap.data()?.status || '').toLowerCase();
      return status === 'returned' || status === 'return';
    });

    console.log(`markOrderTrackingDamaged: found ${snaps.docs.length} tracking docs for order ${orderId}`);
    for (const s of snaps.docs) {
      const data: any = s.data() || {};
      const status = (data.status || '').toString().toLowerCase();
      console.log(`markOrderTrackingDamaged: doc=${s.id} status=${status}`);
      const isDamageSource = hasReturnedRows
        ? status === 'returned' || status === 'return'
        : status === 'completed' || status === 'open';
      if (!isDamageSource) continue;
      const eventKey = getDamagedEventKey(data);
      if (existingKeys.has(eventKey)) {
        console.log('[Tracking][damaged] skip duplicate invoice/status/itemCode', { orderId, invoiceNumber: data.invoiceNumber, itemCode: data.itemCode, trackingId: s.id, eventKey });
        continue;
      }

      const onlineCreatedAt = new Date();
      const offlineCreatedAt = new Date();

      const newDoc: any = {
        companyId: data.companyId || undefined,
        storeId: data.storeId || undefined,
        orderId: data.orderId || orderId,
        invoiceNumber: data.invoiceNumber || undefined,
        customerId: data.customerId || undefined,
        itemCode: data.itemCode || data.productCode || undefined,
        batchNumber: data.batchNumber || 1,
        itemIndex: data.itemIndex ?? 0,
        orderDetailsId: data.orderDetailsId || undefined,
        productId: data.productId,
        productName: data.productName,
        price: data.price,
        quantity: data.quantity,
        total: data.total,
        uid: data.uid || data.createdBy || undefined,
        cashierId: data.cashierId || data.createdBy || undefined,
        status: 'damaged',
        createdAt: this.networkService.isOnline() ? onlineCreatedAt : offlineCreatedAt,
        createdBy: damagedBy || data.updatedBy || data.createdBy || 'system',
        updatedAt: this.networkService.isOnline() ? onlineCreatedAt : offlineCreatedAt,
        updatedBy: damagedBy || data.updatedBy || data.createdBy || 'system',
        version: environment.version
      };
      if (reason) newDoc.updateReason = reason;

      try {
        if (navigator.onLine) {
          const colRef = collection(this.firestore, 'ordersSellingTracking');
          const ref = doc(colRef as any);
          const payload = this.sanitizeForFirestore(newDoc);
          console.log(`markOrderTrackingDamaged: creating damaged doc online for tracking=${s.id} -> tentativeId=${ref.id}`);
          await setDoc(ref as any, payload as any);
          createdIds.push(ref.id);
          existingKeys.add(eventKey);

          // After creating the damaged tracking doc, deduct from product.totalStock and latest productInventory batch
          try {
            const productId = data.productId;
            const qty = Number(data.quantity || 0);
            if (productId && qty > 0) {
              // find latest active batch (most recent receivedAt)
              // NOTE: querying with multiple where+orderBy combinations can require a composite index.
              // To avoid requiring a composite index here, fetch the most recent batches for the product
              // and select the first one with status === 'active' locally.
              const batchQ = query(
                collection(this.firestore, 'productInventory'),
                where('productId', '==', productId),
                orderBy('receivedAt', 'desc'),
                limit(10)
              );
              let batchSnaps: any = null;
              let latestBatch = null as any;
              try {
                batchSnaps = await getDocs(batchQ as any);
                if (batchSnaps && !batchSnaps.empty) {
                  for (const b of batchSnaps.docs) {
                    const bd: any = b.data() || {};
                    if ((bd.status || 'active').toString().toLowerCase() === 'active') {
                      latestBatch = b;
                      break;
                    }
                  }
                  // fallback to the first snapshot if none are active
                  if (!latestBatch) latestBatch = batchSnaps.docs[0];
                }
              } catch (queryErr) {
                // If Firestore complains about missing composite index, fallback to a simpler query
                const msg = (queryErr && (queryErr as any).message) ? (queryErr as any).message : String(queryErr);
                console.warn('markOrderTrackingDamaged: batch query failed, falling back to simpler query:', msg);
                try {
                  const fallbackQ = query(
                    collection(this.firestore, 'productInventory'),
                    where('productId', '==', productId),
                    limit(10)
                  );
                  const fallbackSnaps = await getDocs(fallbackQ as any);
                  if (fallbackSnaps && !fallbackSnaps.empty) {
                    // Sort on client by receivedAt desc and pick first active
                    const docs = fallbackSnaps.docs.slice().sort((a: any, b: any) => {
                      const ad = (a.data()?.receivedAt as any) || new Date(0);
                      const bd = (b.data()?.receivedAt as any) || new Date(0);
                      const at = ad instanceof Date ? ad.getTime() : (typeof ad === 'number' ? ad : new Date(ad).getTime());
                      const bt = bd instanceof Date ? bd.getTime() : (typeof bd === 'number' ? bd : new Date(bd).getTime());
                      return bt - at;
                    });
                    for (const b of docs) {
                      const bd: any = b.data() || {};
                      if ((bd.status || 'active').toString().toLowerCase() === 'active') {
                        latestBatch = b;
                        break;
                      }
                    }
                    if (!latestBatch) latestBatch = docs[0];
                  }
                } catch (fbErr) {
                  console.warn('markOrderTrackingDamaged: fallback batch query also failed', fbErr);
                }
              }

              await runTransaction(this.firestore, async (transaction) => {
                // First: read all documents needed by the transaction (product and batch)
                const productRef = doc(this.firestore, 'products', productId);
                const productSnap = await transaction.get(productRef as any);
                if (!productSnap.exists()) {
                  throw new Error(`Product ${productId} not found while applying damage deduction`);
                }

                let batchRef: any = null;
                let batchSnap: any = null;
                let batchData: any = null;
                if (latestBatch) {
                  batchRef = doc(this.firestore, 'productInventory', latestBatch.id as any);
                  batchSnap = await transaction.get(batchRef as any);
                  if (!batchSnap.exists()) {
                    throw new Error(`Batch ${latestBatch.id} not found during damage transaction`);
                  }
                  batchData = batchSnap.data();
                }

                // All reads complete; now compute new values and perform writes
                const prodData: any = productSnap.data();
                const currentTotal = Number(prodData.totalStock || 0);
                const newTotal = Math.max(0, currentTotal - qty);
                transaction.update(productRef as any, { totalStock: newTotal, lastUpdated: new Date(), updatedAt: new Date(), updatedBy: damagedBy || 'system' } as any);

                if (batchSnap && batchData) {
                  const currentQty = Number(batchData.quantity || 0);
                  const newBatchQty = Math.max(0, currentQty - qty);
                  const updateData: any = {
                    quantity: newBatchQty,
                    totalDeducted: (batchData.totalDeducted || 0) + qty,
                    updatedAt: new Date(),
                    status: newBatchQty === 0 ? 'inactive' : batchData.status
                  };
                  transaction.update(batchRef as any, updateData);

                  // record deduction referencing batch
                  const dedRecord = {
                    eventType: 'damage' as const,
                    productId,
                    itemCode: data.itemCode || '',
                    batchId: batchData.batchId || null,
                    quantity: qty,
                    totalStock: prodData?.totalStock || 0,  // Capture product's totalStock at deduction time
                    deductedAt: new Date(),
                    createdAt: new Date(),
                    note: 'DAMAGED - client',
                    deductedBy: damagedBy || null,
                    orderId: orderId
                  };
                  const dedRef = doc(collection(this.firestore, 'inventoryTracking'));
                  const sanitizedDedRecord = this.sanitizeForFirestore(dedRecord);
                  transaction.set(dedRef, sanitizedDedRecord as any);
                } else {
                  // No batch found — still record product deduction and an inventoryTracking record without batch
                  const dedRecord = {
                    eventType: 'damage' as const,
                    productId,
                    itemCode: data.itemCode || '',
                    batchId: null,
                    quantity: qty,
                    totalStock: prodData?.totalStock || 0,  // Capture product's totalStock at deduction time
                    deductedAt: new Date(),
                    createdAt: new Date(),
                    note: 'DAMAGED - no-batch',
                    deductedBy: damagedBy || null,
                    orderId: orderId
                  };
                  const dedRef = doc(collection(this.firestore, 'inventoryTracking'));
                  const sanitizedDedRecord = this.sanitizeForFirestore(dedRecord);
                  transaction.set(dedRef, sanitizedDedRecord as any);
                }
              });

              console.log(`markOrderTrackingDamaged: inventory adjusted for product ${productId} qty ${qty}`);
            }
          } catch (invErr) {
            console.error('markOrderTrackingDamaged: inventory adjustment failed', invErr);
            // Continue; we already created the tracking doc — report error
            errors.push({ id: ref.id, error: (invErr && (invErr as any).message) ? (invErr as any).message : String(invErr) });
          }

          created++;
          console.log(`markOrderTrackingDamaged: success created=${created}, pushed id=${ref.id}`);
          console.log('[Tracking][damaged] created online', { orderId, invoiceNumber: newDoc.invoiceNumber, status: newDoc.status, sourceId: s.id, trackingId: ref.id });
        } else {
          const payload = this.sanitizeForFirestore(newDoc);
          console.log(`markOrderTrackingDamaged: queueing offline damaged doc for tracking=${s.id}`);
          await this.offlineDocService.createDocument('ordersSellingTracking', payload as any);
          // Optimistic local product update when offline
          try {
            const productId = data.productId;
            const qty = Number(data.quantity || 0);
            if (productId && qty > 0) {
              const product = this.productService.getProduct(productId);
              const current = product?.totalStock ?? 0;
              const newTotal = Math.max(0, current - qty);
              await this.productService.updateProduct(productId, { totalStock: newTotal, lastUpdated: new Date() } as any);
              console.log(`markOrderTrackingDamaged: optimistic product totalStock updated offline ${productId} ${current} -> ${newTotal}`);
            }
          } catch (localErr) {
            console.warn('markOrderTrackingDamaged: optimistic product update failed', localErr);
          }
          created++;
          console.log(`markOrderTrackingDamaged: offline queued created=${created}`);
        }
      } catch (e) {
        console.error(`markOrderTrackingDamaged: error creating damaged doc for tracking=${s.id}`, e);
        const errMsg = (e && (e as any).message) ? (e as any).message : String(e);
        errors.push({ id: s.id, error: errMsg });
      }
    }
  } catch (e) {
    errors.push({ id: 'query', error: e });
  }

  // Also handle any pending offline returned docs and queue damaged copies
  try {
    const pending = await this.offlineDocService.getPendingDocuments();
    console.log(`Damaged check: found ${pending.length} pending offline docs`);
    for (const pd of pending) {
      try {
        if (pd.collectionName === 'ordersSellingTracking' && pd.data && pd.data.orderId === orderId && pd.data.status === 'returned') {
          const newDoc: any = {
            companyId: pd.data.companyId || undefined,
            storeId: pd.data.storeId || undefined,
            orderId: pd.data.orderId || orderId,
            invoiceNumber: pd.data.invoiceNumber || undefined,
            customerId: pd.data.customerId || undefined,
            itemCode: pd.data.itemCode || pd.data.productCode || undefined,
            batchNumber: pd.data.batchNumber || 1,
            itemIndex: pd.data.itemIndex ?? 0,
            orderDetailsId: pd.data.orderDetailsId || undefined,
            productId: pd.data.productId,
            productName: pd.data.productName,
            price: pd.data.price,
            quantity: pd.data.quantity,
            total: pd.data.total,
            uid: pd.data.uid || pd.data.createdBy || undefined,
            cashierId: pd.data.cashierId || pd.data.createdBy || undefined,
            status: 'damaged',
            createdAt: new Date(),
            createdBy: damagedBy || pd.data.createdBy || 'system',
            updatedAt: new Date(),
            updatedBy: damagedBy || pd.data.createdBy || 'system'
          };
          const payload = this.sanitizeForFirestore(newDoc);
          console.log(`Offline: creating NEW damaged doc for pending ${pd.id}, productId=${pd.data.productId}, qty=${pd.data.quantity}`);
          await this.offlineDocService.createDocument('ordersSellingTracking', payload);
          created++;
        }
      } catch (e) {
        console.error(`Failed to create damaged doc for pending ${pd.id}`, e);
        errors.push({ id: pd.id, error: e });
      }
    }
  } catch (e) {
    console.error(`Damaged pending-check failed for order ${orderId}`, e);
    errors.push({ id: 'pending-check', error: e });
  }

  console.log(`Damage process completed for order ${orderId}: created=${created}, errors=${errors.length}`);
  console.log('[Tracking][damaged] complete', { orderId, created, errors: errors.length });
  return { created, errors, createdIds };
}

/**
 * Create unpaid tracking entries directly from order items.
 * Also records the unpaid ledger entry.
 */
async createUnpaidTrackingFromOrder(
  orderId: string,
  companyId: string,
  storeId: string,
  items: Array<{
    productId: string;
    productName?: string;
    productCode?: string;
    skuId?: string;
    quantity: number;
    price: number;
    total: number;
  }>,
  unpaidBy?: string,
  reason?: string
): Promise<{ created: number; errors: any[]; createdIds?: string[] }> {
  const errors: any[] = [];
  let created = 0;
  const createdIds: string[] = [];
  let totalAmount = 0;
  let totalQuantity = 0;

  console.log(`createUnpaidTrackingFromOrder: creating unpaid tracking for order ${orderId} with ${items.length} items`);
  console.log(`createUnpaidTrackingFromOrder: companyId=${companyId}, storeId=${storeId}`);
  let idx = 0;
  for (const item of items) {
    try {
      totalAmount += Number(item.total || 0);
      totalQuantity += Number(item.quantity || 0);

      const now = new Date();
      const newDoc: any = {
        companyId,
        storeId,
        orderId,
        batchNumber: 1,
        itemIndex: idx,
        productId: item.productId,
        productName: item.productName,
        productCode: item.productCode,
        skuId: item.skuId,
        price: item.price,
        quantity: item.quantity,
        total: item.total,
        uid: unpaidBy || 'system',
        cashierId: unpaidBy || 'system',
        status: 'unpaid',
        createdAt: now,
        createdBy: unpaidBy || 'system',
        updatedAt: now,
        updatedBy: unpaidBy || 'system',
        version: environment.version
      };
      if (reason) newDoc.updateReason = reason;

      const colRef = collection(this.firestore, 'ordersSellingTracking');
      const ref = doc(colRef as any);
      const payload = this.sanitizeForFirestore(newDoc);
      console.log(`createUnpaidTrackingFromOrder: creating unpaid doc for item ${idx} -> newId=${ref.id}`);
      await setDoc(ref as any, payload as any);
      createdIds.push(ref.id);
      created++;
      idx++;
    } catch (e) {
      console.error(`createUnpaidTrackingFromOrder: error creating unpaid doc for item ${idx}`, e);
      const errMsg = (e && (e as any).message) ? (e as any).message : String(e);
      errors.push({ id: `item-${idx}`, error: errMsg });
      idx++;
    }
  }

  console.log(`Unpaid tracking created for order ${orderId}: created=${created}, errors=${errors.length}`);
  return { created, errors, createdIds };
}

/**
 * Mark order tracking as 'unpaid'.
  * Creates new tracking docs with status 'unpaid' from existing completed or active items.
 * @deprecated Use createUnpaidTrackingFromOrder instead for direct creation from order items
 */
async markOrderTrackingUnpaid(orderId: string, unpaidBy?: string, reason?: string): Promise<{ created: number; errors: any[]; createdIds?: string[] }> {
  const errors: any[] = [];
  let created = 0;
  const createdIds: string[] = [];
  let totalAmount = 0;
  let totalQuantity = 0;
  let firstCompanyId = '';
  let firstStoreId = '';
  
  try {
    const q = query(collection(this.firestore, 'ordersSellingTracking'), where('orderId', '==', orderId));
    const snaps = await getDocs(q as any);

    console.log(`markOrderTrackingUnpaid: found ${snaps.docs.length} tracking docs for order ${orderId}`);
    for (const s of snaps.docs) {
      const data: any = s.data() || {};
      const status = (data.status || '').toString().toLowerCase();
      console.log(`markOrderTrackingUnpaid: doc=${s.id} status=${status}`);
      // Create unpaid copies for completed or active items
      if (!['completed', 'open'].includes(status)) continue;

      // Track totals for single ledger entry
      if (!firstCompanyId) firstCompanyId = data.companyId;
      if (!firstStoreId) firstStoreId = data.storeId;
      totalAmount += Number(data.total || 0);
      totalQuantity += Number(data.quantity || 0);

      const now = new Date();
      const newDoc: any = {
        companyId: data.companyId || undefined,
        storeId: data.storeId || undefined,
        orderId: data.orderId || orderId,
        batchNumber: data.batchNumber || 1,
        itemIndex: data.itemIndex ?? 0,
        orderDetailsId: data.orderDetailsId || undefined,
        productId: data.productId,
        productName: data.productName,
        productCode: data.productCode,
        skuId: data.skuId,
        price: data.price,
        quantity: data.quantity,
        total: data.total,
        uid: data.uid || data.createdBy || undefined,
        cashierId: data.cashierId || data.createdBy || undefined,
        status: 'unpaid',
        createdAt: now,
        createdBy: unpaidBy || data.updatedBy || data.createdBy || 'system',
        updatedAt: now,
        updatedBy: unpaidBy || data.updatedBy || data.createdBy || 'system',
        version: environment.version
      };
      if (reason) newDoc.updateReason = reason;

      try {
        const colRef = collection(this.firestore, 'ordersSellingTracking');
        const ref = doc(colRef as any);
        const payload = this.sanitizeForFirestore(newDoc);
        console.log(`markOrderTrackingUnpaid: creating unpaid doc for tracking=${s.id} -> newId=${ref.id}`);
        await setDoc(ref as any, payload as any);
        createdIds.push(ref.id);
        created++;
        console.log(`markOrderTrackingUnpaid: success created=${created}, pushed id=${ref.id}`);
      } catch (e) {
        console.error(`markOrderTrackingUnpaid: error creating unpaid doc for tracking=${s.id}`, e);
        const errMsg = (e && (e as any).message) ? (e as any).message : String(e);
        errors.push({ id: s.id, error: errMsg });
      }
    }

  } catch (e) {
    errors.push({ id: 'query', error: e });
  }

  console.log(`Unpaid process completed for order ${orderId}: created=${created}, errors=${errors.length}`);
  return { created, errors, createdIds };
}

/**
 * Mark order tracking as 'recovered'.
 * Creates new tracking docs with status 'recovered' from existing 'unpaid' items.
 * Called when an unpaid order is paid.
 */
async markOrderTrackingRecovered(orderId: string, recoveredBy?: string, reason?: string): Promise<{ created: number; errors: any[]; createdIds?: string[] }> {
  const errors: any[] = [];
  let created = 0;
  const createdIds: string[] = [];
  let totalAmount = 0;
  let totalQuantity = 0;
  let firstCompanyId = '';
  let firstStoreId = '';

  try {
    const q = query(collection(this.firestore, 'ordersSellingTracking'), where('orderId', '==', orderId));
    const snaps = await getDocs(q as any);

    console.log(`markOrderTrackingRecovered: found ${snaps.docs.length} tracking docs for order ${orderId}`);
    for (const s of snaps.docs) {
      const data: any = s.data() || {};
      const status = (data.status || '').toString().toLowerCase();
      console.log(`markOrderTrackingRecovered: doc=${s.id} status=${status}`);
      // Only create recovered copies for unpaid items
      if (status !== 'unpaid') continue;

      // Track totals for single ledger entry
      if (!firstCompanyId) firstCompanyId = data.companyId;
      if (!firstStoreId) firstStoreId = data.storeId;
      totalAmount += Number(data.total || 0);
      totalQuantity += Number(data.quantity || 0);

      const now = new Date();
      const newDoc: any = {
        companyId: data.companyId || undefined,
        storeId: data.storeId || undefined,
        orderId: data.orderId || orderId,
        batchNumber: data.batchNumber || 1,
        itemIndex: data.itemIndex ?? 0,
        orderDetailsId: data.orderDetailsId || undefined,
        productId: data.productId,
        productName: data.productName,
        productCode: data.productCode,
        skuId: data.sku,
        price: data.price,
        quantity: data.quantity,
        total: data.total,
        uid: data.uid || data.createdBy || undefined,
        cashierId: data.cashierId || data.createdBy || undefined,
        status: 'recovered',
        createdAt: now,
        createdBy: recoveredBy || data.updatedBy || data.createdBy || 'system',
        updatedAt: now,
        updatedBy: recoveredBy || data.updatedBy || data.createdBy || 'system',
        version: environment.version
      };
      if (reason) newDoc.updateReason = reason;

      try {
        const colRef = collection(this.firestore, 'ordersSellingTracking');
        const ref = doc(colRef as any);
        const payload = this.sanitizeForFirestore(newDoc);
        console.log(`markOrderTrackingRecovered: creating recovered doc for tracking=${s.id} -> newId=${ref.id}`);
        await setDoc(ref as any, payload as any);
        createdIds.push(ref.id);
        created++;
        console.log(`markOrderTrackingRecovered: success created=${created}, pushed id=${ref.id}`);
      } catch (e) {
        console.error(`markOrderTrackingRecovered: error creating recovered doc for tracking=${s.id}`, e);
        const errMsg = (e && (e as any).message) ? (e as any).message : String(e);
        errors.push({ id: s.id, error: errMsg });
      }
    }

  } catch (e) {
    errors.push({ id: 'query', error: e });
  }

  console.log(`Recovered process completed for order ${orderId}: created=${created}, errors=${errors.length}`);
  return { created, errors, createdIds };
}



  /**
   * Remove undefined fields from object (Firestore rejects undefined values)
   */
  private removeUndefinedFields(obj: any): any {
    const cleaned: any = {};
    for (const key in obj) {
      if (obj[key] !== undefined) {
        cleaned[key] = obj[key];
      }
    }
    return cleaned;
  }

  /**
   * Log a batch of sale items for later reconciliation and apply stock deltas to products.
   * Best-effort per item; continues on individual failures, returns summary.
   */
  private async hasExistingTrackingForOrderItems(
    orderId: string,
    items: Array<{ productId: string; itemCode?: string; productName?: string }> 
  ): Promise<boolean> {
    if (!orderId || !items.length) {
      return false;
    }

    const trackingQuery = query(
      collection(this.firestore, 'ordersSellingTracking'),
      where('orderId', '==', orderId)
    );
    const trackingSnap = await getDocs(trackingQuery as any);
    const trackedKeys = new Set<string>();

    trackingSnap.docs.forEach((docSnap: any) => {
      const data = docSnap.data() || {};
      const status = String(data.status || '').trim().toLowerCase();
      if (!status) {
        return;
      }

      const key = `${String(data.productId || '').trim()}|${String(data.itemCode || data.productCode || '').trim()}`.trim();
      if (key) {
        trackedKeys.add(key);
      }
    });

    return items.every(item => {
      const key = `${String(item.productId || '').trim()}|${String(item.itemCode || '').trim()}`.trim();
      return trackedKeys.has(key);
    });
  }

  private async logSaleAndAdjustStockAtomic(
    ctx: {
      companyId: string;
      storeId: string;
      orderId: string;
      status: string;
      invoiceNumber?: string;
      customerId?: string;
      cashierId: string;
      cashierEmail?: string;
      cashierName?: string;
    },
    items: Array<{
      productId: string;
      itemCode?: string;
      productCode?: string;
      productName?: string;
      quantity: number;
      unitPrice: number;
      lineTotal: number;
      costPrice?: number;
      skuId?: string;
      tags?: string[];
      tagLabels?: string[];
      discount?: number;
      discountType?: 'percentage' | 'fixed' | 'none' | string;
      vat?: number;
      isVatExempt?: boolean;
      batchNumber?: number;
      isStockTracked?: boolean;
    }>,
    existingTrackingLine?: { ref: any; id: string; data: Record<string, any>; itemIndex: number }
  ): Promise<{ success: boolean; tracked: number; adjusted: number; errors: Array<{ productId: string; error: any }> }> {
    const trackingStatus = String(ctx.status || 'open').trim().toLowerCase();
    const isCompletedSale = trackingStatus === 'completed';
    const applyFifoNow = isCompletedSale && this.networkService.isOnline();
    const plans: any[] = [];
    try {
      if (!this.networkService.isOnline()) {
        throw new Error('Inventory processing requires connectivity; persist the sale line before processing it');
      }

      if (isCompletedSale && (!ctx.orderId || ctx.orderId === 'unknown-order')) {
        throw new Error('A completed sale requires a stable orderId for inventory idempotency');
      }

      const batchReferencesByProduct = new Map<string, Array<{ id: string; ref: any }>>();
      if (applyFifoNow) {
        for (const item of items) {
          if (item.isStockTracked !== true || batchReferencesByProduct.has(item.productId)) continue;
          batchReferencesByProduct.set(
            item.productId,
            await this.getInventoryBatchReferences(item.productId, ctx.storeId)
          );
        }
      }

      await this.runInventoryTransaction(async transaction => {
        plans.length = 0;
        const plannedProductQuantities = new Map<string, number>();
        const plannedBatchQuantities = new Map<string, number>();
        const plannedBatchWrites = new Map<string, {
          ref: any;
          quantity: number;
          totalDeducted: number;
          status: string;
        }>();
        const pendingBatchReservations = new Map<string, number>();
        if (existingTrackingLine) {
          const currentLineSnapshot = await transaction.get(existingTrackingLine.ref as any);
          if (!currentLineSnapshot.exists()) {
            throw new Error(`Sale line ${existingTrackingLine.id} no longer exists`);
          }
          const currentLine = currentLineSnapshot.data() as any;
          if (String(currentLine.status || '').toLowerCase() !== 'completed' ||
              currentLine.isStockTracked !== (items[0]?.isStockTracked === true) ||
              String(currentLine.productId || '') !== String(items[0]?.productId || '') ||
              String(currentLine.itemCode || '') !== String(items[0]?.itemCode || '')) {
            throw new Error(`Sale line ${existingTrackingLine.id} changed before inventory processing`);
          }
        }

        // Read and validate the complete order before issuing any transaction writes.
        for (let itemIndex = 0; itemIndex < items.length; itemIndex++) {
          const item = items[itemIndex];
          const itemCode = String(item.itemCode || '').trim();
          if (isCompletedSale && item.isStockTracked === true && !itemCode) {
            throw new Error(`Missing itemCode for completed sale item ${item.productId}`);
          }

          const saleLineIndex = existingTrackingLine?.itemIndex ?? itemIndex;
          const lockRef = isCompletedSale
            ? this.createInventoryDocumentReference('inventorySaleLocks', createInventorySaleLockId(
              ctx.orderId,
              saleLineIndex,
              item.productId,
              itemCode
            ))
            : null;
          const productRef = this.createInventoryDocumentReference('products', item.productId);
          if (lockRef) {
            const lockSnap = await transaction.get(lockRef as any);
            if (lockSnap.exists()) {
              throw new Error(`Sale line inventory already processed: ${ctx.orderId}|${saleLineIndex}`);
            }
          }

          const productSnap = await transaction.get(productRef as any);
          if (!productSnap.exists()) {
            throw new Error(`Product ${item.productId} not found`);
          }
          const productData = productSnap.data() as any;
          const product = this.productService.getProduct(item.productId);
          const previousTotalStock = Number(productData.totalStock || 0);
          const now = new Date();
          const requestedQty = Math.max(0, Number(item.quantity || 0));
          let actualCost = Number(item.costPrice || 0);

          const isStockTracked = item.isStockTracked === true;
          const shouldDeductProductStock = isCompletedSale;
          const isFifoDeduction = shouldDeductProductStock && isStockTracked;
          const priorProductQuantity = shouldDeductProductStock
            ? plannedProductQuantities.get(item.productId) || 0
            : 0;
          const fulfilledQty = isFifoDeduction
            ? Math.min(requestedQty, Math.max(0, previousTotalStock - priorProductQuantity))
            : requestedQty;
          if (isFifoDeduction && fulfilledQty < requestedQty) {
            throw new Error(`Insufficient stock for product ${item.productId}. Fulfilled ${fulfilledQty} of ${requestedQty}.`);
          }
          if (fulfilledQty <= 0 && requestedQty > 0) {
            throw new Error(`Insufficient stock for product ${item.productId}`);
          }
          if (!actualCost && Number(productData.costPrice || 0) > 0) {
            actualCost = Number(productData.costPrice || 0);
          }

          const totalProductQuantity = priorProductQuantity + fulfilledQty;
          if (shouldDeductProductStock) {
            plannedProductQuantities.set(item.productId, totalProductQuantity);
          }

          const allocations: Array<{
            batchId: string;
            refId: string;
            costPrice: number;
            quantity: number;
            ref: any;
          }> = [];
          if (applyFifoNow && isFifoDeduction && fulfilledQty > 0) {
            const batches = [];
            for (const batchReference of batchReferencesByProduct.get(item.productId) || []) {
              const batchSnapshot = await transaction.get(batchReference.ref as any);
              if (!batchSnapshot.exists()) continue;
              const data = batchSnapshot.data() as any;
              batches.push({
                ...data,
                id: batchSnapshot.id || batchReference.id,
                ref: batchSnapshot.ref || batchReference.ref,
                status: data.companyId === ctx.companyId ? String(data.status || '') : 'inactive',
                quantity: Number(data.quantity || 0)
              });
            }

            let pendingToReserve = pendingBatchReservations.get(item.productId);
            if (pendingToReserve === undefined) {
              pendingToReserve = Number(productData.pendingBatchDeductionQty || 0);
            }
            const batchPlan = planFifoBatchDeductions(
              batches,
              fulfilledQty,
              pendingToReserve,
              plannedBatchQuantities,
              actualCost
            );
            for (const [batchId, quantity] of batchPlan.plannedBatchQuantities) {
              plannedBatchQuantities.set(batchId, quantity);
            }
            for (const [batchId, write] of batchPlan.batchWrites) {
              plannedBatchWrites.set(batchId, write);
            }
            allocations.push(...batchPlan.allocations);
            pendingBatchReservations.set(item.productId, batchPlan.pendingReservation);
            if (batchPlan.remainingQuantity > 0) {
              const activeBatchQuantity = batches.reduce(
                (total, batch) => total + (String(batch.status || '').toLowerCase() === 'active' ? Math.max(0, Number(batch.quantity || 0)) : 0),
                0
              );
              const productLabel = String(productData.productCode || item.productCode || item.productName || item.productId);
              const legacyStock = Number(productData.stock || 0);
              const legacyStockNote = legacyStock !== previousTotalStock ? ` (legacy stock field: ${legacyStock})` : '';
              throw new Error(
                `Insufficient FIFO batch stock for ${productLabel}. Product total stock: ${previousTotalStock}${legacyStockNote}; ` +
                `active batch stock in store ${ctx.storeId}: ${activeBatchQuantity}; ` +
                `pending batch deductions: ${Number(productData.pendingBatchDeductionQty || 0)}; ` +
                `short: ${batchPlan.remainingQuantity}. No stock updates were committed; manual reconciliation is required.`
              );
            }
            const allocatedQty = allocations.reduce((sum, allocation) => sum + allocation.quantity, 0);
            const allocatedCost = allocations.reduce(
              (sum, allocation) => sum + allocation.costPrice * allocation.quantity,
              0
            );
            if (allocatedQty > 0) actualCost = allocatedCost / allocatedQty;
          }

          plans.push({
            item,
            itemCode,
            saleLineIndex,
            isStockTracked,
            lockRef,
            productRef,
            product,
            productData,
            previousTotalStock,
            updatedTotalStock: shouldDeductProductStock ? previousTotalStock - totalProductQuantity : previousTotalStock,
            shouldDeductProductStock,
            previousPendingBatchDeductionQty: Number(productData.pendingBatchDeductionQty || 0),
            fulfilledQty,
            actualCost,
            allocations,
            now,
            trackingRef: existingTrackingLine?.ref ?? this.createInventoryDocumentReference('ordersSellingTracking'),
            isExistingTrackingLine: !!existingTrackingLine
          });
        }

        for (const plan of plans) {
          const { item, isStockTracked, productRef, now } = plan;
          if (plan.shouldDeductProductStock) {
            const productUpdates: Record<string, unknown> = {
              totalStock: plan.updatedTotalStock,
              lastUpdated: now,
              updatedAt: now,
              updatedBy: ctx.cashierId
            };
            if (isStockTracked) {
              productUpdates['pendingBatchDeductionQty'] = plan.previousPendingBatchDeductionQty;
            }
            transaction.update(productRef as any, productUpdates as any);
          }

          const trackedTotal = Number(item.quantity || 0) > 0
            ? Number(item.lineTotal || 0) * plan.fulfilledQty / Number(item.quantity)
            : 0;
          if (!plan.isExistingTrackingLine) transaction.set(plan.trackingRef as any, this.removeUndefinedFields({
            companyId: ctx.companyId,
            storeId: ctx.storeId,
            orderId: ctx.orderId,
            invoiceNumber: ctx.invoiceNumber || '',
            customerId: ctx.customerId || '',
            batchNumber: item.batchNumber || 1,
            itemIndex: plan.saleLineIndex,
            createdAt: now,
            createdBy: ctx.cashierId,
            updatedAt: now,
            updatedBy: ctx.cashierId,
            uid: ctx.cashierId,
            status: trackingStatus,
            productId: item.productId,
            itemCode: plan.itemCode,
            productName: item.productName,
            productCode: (item as any).productCode,
            skuId: item.skuId || (item as any).sku,
            cost: plan.actualCost,
            price: item.unitPrice,
            quantity: plan.fulfilledQty,
            discount: item.discount ?? 0,
            discountType: item.discountType ?? 'none',
            vat: item.vat ?? 0,
            total: trackedTotal,
            isVatExempt: !!item.isVatExempt,
            runningBalanceTotalStock: plan.updatedTotalStock,
            isStockTracked,
            category: plan.product?.category,
            tagLabels: item.tagLabels ?? plan.product?.tagLabels,
            tags: item.tags ?? plan.product?.tags,
            cashierId: ctx.cashierId,
            cashierEmail: ctx.cashierEmail,
            cashierName: ctx.cashierName,
            version: environment.version,
            number: (item as any).number
          }) as any);

          for (const allocation of plan.allocations) {
            transaction.set(this.createInventoryDocumentReference('inventoryTracking') as any, this.removeUndefinedFields({
              eventType: 'completed',
              companyId: ctx.companyId,
              storeId: ctx.storeId,
              orderId: ctx.orderId,
              saleTrackingId: plan.trackingRef.id,
              saleLineIndex: plan.saleLineIndex,
              invoiceNumber: ctx.invoiceNumber || '',
              productId: item.productId,
              itemCode: item.itemCode || '',
              productName: item.productName || '',
              productCode: (item as any).productCode || '',
              skuId: item.skuId || (item as any).sku || '',
              batchId: allocation.batchId,
              refId: allocation.refId,
              costPrice: allocation.costPrice,
              sellingPrice: Number(item.unitPrice || 0),
              quantity: allocation.quantity,
              runningBalanceTotalStock: plan.updatedTotalStock,
              isStockTracked,
              deductedAt: now,
              deductedBy: ctx.cashierId,
              createdBy: ctx.cashierId,
              createdAt: now,
              note: 'Online checkout - FIFO batch deduction'
            }) as any);
          }

          if (isCompletedSale && !isStockTracked) {
            const saleSnapshotRef = this.createInventoryDocumentReference(
              'inventoryTracking',
              `sale-${createInventorySaleLockId(ctx.orderId, plan.saleLineIndex, item.productId, plan.itemCode)}`
            );
            transaction.set(saleSnapshotRef as any, this.removeUndefinedFields({
              eventType: 'sale',
              stockMovement: true,
              isStockTracked: false,
              companyId: ctx.companyId,
              storeId: ctx.storeId,
              orderId: ctx.orderId,
              saleTrackingId: plan.trackingRef.id,
              saleLineIndex: plan.saleLineIndex,
              invoiceNumber: ctx.invoiceNumber || '',
              productId: item.productId,
              itemCode: plan.itemCode,
              productName: item.productName || '',
              productCode: (item as any).productCode || '',
              skuId: item.skuId || (item as any).sku || '',
              quantity: plan.fulfilledQty,
              costPrice: Number(plan.productData?.costPrice ?? item.costPrice ?? 0),
              sellingPrice: Number(plan.productData?.sellingPrice ?? item.unitPrice ?? 0),
              runningBalanceTotalStock: plan.updatedTotalStock,
              deductedAt: now,
              createdAt: now,
              deductedBy: ctx.cashierId,
              createdBy: ctx.cashierId,
              note: 'Product stock deducted for non-stock-tracked sale; no FIFO batch movement'
            }) as any);
          }

          if (plan.isExistingTrackingLine && isStockTracked) {
            transaction.update(plan.trackingRef as any, {
              cost: plan.actualCost,
              runningBalanceTotalStock: plan.updatedTotalStock,
              updatedAt: now
            } as any);
          }

          if (plan.lockRef) transaction.set(plan.lockRef as any, {
            orderId: ctx.orderId,
            itemIndex: plan.saleLineIndex,
            productId: item.productId,
            itemCode: plan.itemCode,
            quantity: plan.fulfilledQty,
            trackingId: plan.trackingRef.id,
            createdAt: now,
            createdBy: ctx.cashierId
          } as any);
        }

        for (const write of plannedBatchWrites.values()) {
          transaction.update(write.ref as any, {
            quantity: write.quantity,
            totalDeducted: write.totalDeducted,
            status: write.status,
            updatedAt: new Date(),
            updatedBy: ctx.cashierId
          } as any);
        }

      });

      for (const plan of plans) {
        if (plan.shouldDeductProductStock && applyFifoNow) {
          this.productService.applyLocalPatch(plan.item.productId, {
            totalStock: plan.updatedTotalStock,
            ...(plan.isStockTracked
              ? { pendingBatchDeductionQty: plan.previousPendingBatchDeductionQty }
              : {}),
            lastUpdated: plan.now,
            updatedAt: plan.now,
            updatedBy: ctx.cashierId
          } as any);
        }
      }

      const errors = plans
        .filter(plan => plan.fulfilledQty < Number(plan.item.quantity || 0))
        .map(plan => ({
          productId: plan.item.productId,
          productCode: plan.item.productCode,
          productName: plan.item.productName,
          error: `Insufficient stock. Fulfilled ${plan.fulfilledQty} of ${plan.item.quantity}.`
        }));
      return {
        success: errors.length === 0,
        tracked: plans.length,
        adjusted: plans.filter(plan => plan.shouldDeductProductStock).length,
        errors
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes('Sale line inventory already processed')) {
        return {
          success: true,
          tracked: 0,
          adjusted: 0,
          errors: []
        };
      }
      return {
        success: false,
        tracked: 0,
        adjusted: 0,
        errors: [{ productId: 'order', error }]
      };
    }
  }

  async logSaleAndAdjustStock(
    ctx: {
      companyId: string;
      storeId: string;
      orderId: string;
      status: string;
      invoiceNumber?: string;
      customerId?: string;
      cashierId: string;
      cashierEmail?: string;
      cashierName?: string;
    },
    items: Array<{
      productId: string;
      itemCode?: string;
      productCode?: string;
      productName?: string;
      quantity: number;
      unitPrice: number;
      lineTotal: number;
      // Optional fields supported for richer tracking
      costPrice?: number;
      skuId?: string;
      tags?: string[];
      tagLabels?: string[];
      discount?: number;
      discountType?: 'percentage' | 'fixed' | 'none' | string;
      vat?: number;
      isVatExempt?: boolean;
      batchNumber?: number;
      /** When false, skip FIFO/stock deduction but still create the tracking record */
      isStockTracked?: boolean;
    }>
  ): Promise<{ success: boolean; tracked: number; adjusted: number; errors: Array<{ productId: string; productCode?: string; productName?: string; error: any }> }> {
    try {
      const status = String(ctx.status || 'open').trim().toLowerCase();
      const completed = status === 'completed';
      if (completed && items.some(item => item.isStockTracked === true) &&
          (!ctx.orderId || ctx.orderId === 'unknown-order')) {
        throw new Error('A completed tracked sale requires a stable orderId for inventory idempotency');
      }

      const createdAt = new Date();
      for (let itemIndex = 0; itemIndex < items.length; itemIndex++) {
        const item = items[itemIndex];
        const itemCode = String(item.itemCode || '').trim();
        if (completed && item.isStockTracked === true && !itemCode) {
          throw new Error(`Missing itemCode for completed sale item ${item.productId}`);
        }
        const product = this.productService.getProduct(item.productId);
        const trackingId = createInventorySaleLockId(ctx.orderId, itemIndex, item.productId, itemCode);
        await this.offlineDocService.createDocumentWithId(
          'ordersSellingTracking',
          trackingId,
          this.removeUndefinedFields({
            companyId: ctx.companyId,
            storeId: ctx.storeId,
            orderId: ctx.orderId,
            invoiceNumber: ctx.invoiceNumber || '',
            customerId: ctx.customerId || '',
            batchNumber: item.batchNumber || 1,
            itemIndex,
            createdAt,
            createdBy: ctx.cashierId,
            updatedAt: createdAt,
            updatedBy: ctx.cashierId,
            uid: ctx.cashierId,
            status,
            productId: item.productId,
            itemCode,
            productName: item.productName || '',
            productCode: (item as any).productCode || '',
            skuId: item.skuId || (item as any).sku || '',
            cost: Number(item.costPrice || 0),
            price: Number(item.unitPrice || 0),
            quantity: Math.max(0, Number(item.quantity || 0)),
            discount: item.discount ?? 0,
            discountType: item.discountType ?? 'none',
            vat: item.vat ?? 0,
            total: Number(item.lineTotal || 0),
            isVatExempt: !!item.isVatExempt,
            isStockTracked: item.isStockTracked === true,
            category: product?.category,
            tagLabels: item.tagLabels ?? product?.tagLabels,
            tags: item.tags ?? product?.tags,
            cashierId: ctx.cashierId,
            cashierEmail: ctx.cashierEmail,
            cashierName: ctx.cashierName,
            version: environment.version,
            ...(!this.networkService.isOnline() ? { _offlineCreated: true } : {})
          }),
          !this.networkService.isOnline()
        );
      }

      if (!completed || !this.networkService.isOnline()) {
        return { success: true, tracked: items.length, adjusted: 0, errors: [] };
      }

      const processing = await this.processPendingInventoryForOrder(ctx.orderId);
      return {
        success: processing.errors.length === 0,
        tracked: items.length,
        adjusted: processing.processed,
        errors: processing.errors.map(error => ({
          productId: error.productId,
          productCode: error.productCode,
          productName: error.productName,
          error: new Error(error.error)
        }))
      };
    } catch (error) {
      return {
        success: false,
        tracked: 0,
        adjusted: 0,
        errors: [{ productId: 'order', error }]
      };
    }

    /* Legacy implementation retained below temporarily for reference. */
    const colName = 'ordersSellingTracking';
    const errors: Array<{ productId: string; error: any }> = [];
    let tracked = 0;
    let adjusted = 0;
    const trackingStatus = (() => {
      const raw = String(ctx.status || 'open').trim().toLowerCase();
      return ['open', 'completed', 'unpaid', 'recovered', 'returned', 'refunded', 'damaged', 'cancelled'].includes(raw)
        ? raw
        : 'open';
    })();

    // A timed-out checkout can retry the background work after the first attempt
    // already created tracking and deducted stock. Reuse the same item identity
    // so completed sale items are not processed twice for one order.
    const processedSaleKeys = new Set<string>();
    if (ctx.orderId && !['returned', 'refunded', 'damaged', 'cancelled'].includes(trackingStatus)) {
      const existingTrackingQuery = query(
        collection(this.firestore, colName),
        where('orderId', '==', ctx.orderId)
      );
      const existingTrackingSnapshot = await getDocs(existingTrackingQuery);
      existingTrackingSnapshot.docs.forEach(existingDoc => {
        const existingData = existingDoc.data() as any;
        const existingStatus = String(existingData.status || '').trim().toLowerCase();
        if (!['open', 'pending', 'processing', 'completed'].includes(existingStatus)) return;

        const existingItemKey = `${existingData.productId || ''}|${existingData.itemCode || ''}`.trim();
        if (existingItemKey) processedSaleKeys.add(existingItemKey);
      });
    }

    for (const it of items) {
      try {
        const isOffline = !this.networkService.isOnline();
        const saleItemKey = `${it.productId}|${it.itemCode || ''}`.trim();
        if (processedSaleKeys.has(saleItemKey)) {
          console.log(`⏭️ Skipping duplicate sale inventory processing for order ${ctx.orderId}, item ${saleItemKey}`);
          continue;
        }

        // If the product still has stock to sell, deduct it even when the legacy
        // isStockTracked flag is false. The tracking record remains for auditing.
        const isStockTracked = (it as any).isStockTracked === true || (it as any).quantity > 0;

        // Step 1: Find batches for this product using FIFO (oldest first, active only)
        // Query Firestore - it will automatically use its cache when offline
        // Skip entirely for non-tracked products
        let batches: any[] = [];
        
        if (!isOffline && isStockTracked) {
          const batchesQuery = query(
            collection(this.firestore, 'productInventory'),
            where('productId', '==', it.productId),
            where('storeId', '==', ctx.storeId),
            limit(100) // Get more batches since we're filtering/sorting client-side
          );

          let batchesSnapshot;
          try {
            batchesSnapshot = await getDocs(batchesQuery);
            batches = batchesSnapshot.docs.map((doc: any) => ({ id: doc.id, ...doc.data() }));
            
            const isFromCache = batchesSnapshot.metadata.fromCache;
            console.log(`🔥 Firestore returned ${batches.length} batches for product ${it.productId} (source: ${isFromCache ? 'CACHE' : 'SERVER'})`);
          } catch (queryError) {
            console.warn(`⚠️ Failed to query Firestore for product ${it.productId}:`, queryError);
            throw queryError; // Re-throw if online
          }
        } else {
          console.log('📱 Offline: Skipping productInventory FIFO deduction (will reconcile later)');
        }

        // batches array now contains data from Firestore (with cache)
        const allBatches = batches;
        
        console.log(`📊 Retrieved ${allBatches.length} batches for product ${it.productId}`);
        
        // Filter and sort client-side: active status, quantity > 0, matching companyId, FIFO order
        const filteredBatches = allBatches
          .filter(b => {
            const match = b.companyId === ctx.companyId &&
              (b.status || '').toLowerCase() === 'active' &&
              (b.quantity || 0) > 0;
            return match;
          })
          .sort((a, b) => {
            // Sort by batchId ascending (FIFO - oldest first, batchId contains timestamp)
            const aBatchId = String(a.batchId || '');
            const bBatchId = String(b.batchId || '');
            if (aBatchId && bBatchId) {
              return aBatchId.localeCompare(bBatchId);
            }
            // Fallback to receivedAt if batchId not available
            const aTime = a.receivedAt?.toDate?.()?.getTime() || a.receivedAt?.getTime?.() || 0;
            const bTime = b.receivedAt?.toDate?.()?.getTime() || b.receivedAt?.getTime?.() || 0;
            return aTime - bTime;
          })
          .slice(0, 20); // Take first 20 after filtering and sorting

        console.log(`📦 Found ${filteredBatches.length} active batches with stock for product ${it.productId} (FIFO sorted)`);

        // Step 2: Deduct quantity from batches using FIFO and track deductions
        let remainingQty = it.quantity;
        const batchDeductions: Array<{
          batchId: string;
          refId: string;
          costPrice: number;
          deductedQty: number;
        }> = [];

        for (const batch of filteredBatches) {
          if (remainingQty <= 0) break;

          const availableQty = batch.quantity || 0;
          const deductQty = Math.min(remainingQty, availableQty);

          // Update the batch quantity in productInventory
          const batchRef = doc(this.firestore, 'productInventory', batch.id);
          const newQty = availableQty - deductQty;
          const newTotalDeducted = (batch.totalDeducted || 0) + deductQty;
          const newStatus = newQty === 0 ? 'depleted' : 'active';

          // Update Firestore only when online (skip FIFO updates offline)
          if (!isOffline) {
            try {
              await updateDoc(batchRef, {
                quantity: newQty,
                totalDeducted: newTotalDeducted,
                status: newStatus,
                updatedAt: new Date(),
                updatedBy: ctx.cashierId
              });
              console.log(`✅ Updated batch ${batch.batchId} in Firestore`);
            } catch (updateError) {
              console.warn(`⚠️ Failed to update batch ${batch.batchId} in Firestore (will retry via persistence):`, updateError);
              // Firestore offline persistence will queue this update and update its cache automatically
            }
          }

          // Only record deductions for batches where we actually deducted (qty > 0)
          if (deductQty > 0) {
            batchDeductions.push({
              batchId: batch.batchId || batch.id,
              refId: batch.id, // productInventory document ID
              costPrice: batch.costPrice || batch.unitPrice || 0,
              deductedQty: deductQty
            });
          }

          remainingQty -= deductQty;

          console.log(`✅ Deducted ${deductQty} from batch ${batch.batchId}, remaining in batch: ${newQty}`);
        }

        // Step 3: Create inventoryTracking records (one per batch used, sorted by batchId asc)
        // If no batches found, create a generic deduction record for non-batch products.
        // Skip entirely for non-tracked products — we only want the ordersSellingTracking record.
        if (batchDeductions.length === 0 && isStockTracked) {
          console.log(`📦 No batches found for product ${it.productId} - creating non-batch deduction`);
          
          // Get product's costPrice and isStockTracked from products collection
          let productCostPrice = 0;
          let productTotalStock = 0;
          let productIsStockTracked = false;
          try {
            const productRef = doc(this.firestore, 'products', it.productId);
            const productSnap = await getDoc(productRef);
            if (productSnap.exists()) {
              const productData = productSnap.data();
              productCostPrice = Number(productData?.['costPrice'] || 0);
              productTotalStock = Number(productData?.['totalStock'] || 0);
              productIsStockTracked = productData?.['isStockTracked'] ?? false;
              console.log(`💰 Using product costPrice: ₱${productCostPrice}, totalStock: ${productTotalStock}, isStockTracked: ${productIsStockTracked}`);
            }
          } catch (productError) {
            console.warn(`⚠️ Failed to fetch product data for ${it.productId}:`, productError);
          }
          
          const nonBatchDeduction = {
              eventType: 'completed' as const,
              companyId: ctx.companyId,
              storeId: ctx.storeId,
              orderId: ctx.orderId,
              invoiceNumber: ctx.invoiceNumber || '',
              productId: it.productId,
              itemCode: it.itemCode || '',
              productName: it.productName || '',
              productCode: (it as any).productCode || '',
              skuId: (it as any).skuId || (it as any).sku || '',
              
              // No batch tracking - set batchId to null
              batchId: null,
              refId: null,
              costPrice: productCostPrice,
              
              // Deduction details
              quantity: it.quantity,
              runningBalanceTotalStock: productTotalStock,  // Capture product's totalStock at deduction time
              deductedAt: new Date(),
              
              // Audit
              deductedBy: ctx.cashierId,
              createdBy: ctx.cashierId,
              createdAt: new Date(),
              
              // Mark as non-batch product sale
              note: isOffline ? 'Offline capture - pending FIFO' : 'Non-batch product sale',
              ...(isOffline ? { _offlineCreated: true, _offlinePendingFifo: true } : {})
            };

          try {
            const deductionsRef = collection(this.firestore, 'inventoryTracking');
            const sanitizedNonBatch = this.sanitizeForFirestore(nonBatchDeduction);
            const cleanedDoc = this.removeUndefinedFields(sanitizedNonBatch);
            await addDoc(deductionsRef, cleanedDoc);
            console.log(`📝 Created non-batch deduction: product=${it.productId}, qty=${it.quantity}, cost=₱${productCostPrice}`);
          } catch (error) {
            console.warn(`⚠️ Failed to create non-batch deduction:`, error);
          }
        }
        
        // Sort by batchId ascending before creating records
        batchDeductions.sort((a, b) => a.batchId.localeCompare(b.batchId));

        // Fetch product totalStock and isStockTracked once before creating deduction records
        let productTotalStock = 0;
        let productIsStockTracked = false;
        try {
          const productRef = doc(this.firestore, 'products', it.productId);
          const productSnap = await getDoc(productRef);
          if (productSnap.exists()) {
            const productData = productSnap.data();
            productTotalStock = Number(productData?.['totalStock'] || 0);
            productIsStockTracked = productData?.['isStockTracked'] ?? false;
          }
        } catch (productError) {
          console.warn(`⚠️ Failed to fetch product data for ${it.productId}:`, productError);
        }

        for (const deduction of batchDeductions) {
            const deductionDoc = {
              eventType: 'completed' as const,
              companyId: ctx.companyId,
              storeId: ctx.storeId,
              orderId: ctx.orderId,
              invoiceNumber: ctx.invoiceNumber || '',
              productId: it.productId,
              itemCode: it.itemCode || '',
              productName: it.productName || '',
              productCode: (it as any).productCode || '',
              skuId: (it as any).skuId || (it as any).sku || '',
              
              // Batch info
              batchId: deduction.batchId,
              refId: deduction.refId, // productInventory document ID
              costPrice: deduction.costPrice,
              
              // Deduction details
              quantity: deduction.deductedQty,
              runningBalanceTotalStock: productTotalStock,  // Capture product's totalStock at deduction time
              deductedAt: new Date(),
              
              // Audit
              deductedBy: ctx.cashierId,
              createdAt: new Date(),
              
              // Mark as offline-created if offline
              ...(isOffline ? { _offlineCreated: true, _offlinePendingFifo: true } : {})
            };

            // Use Firestore directly for automatic offline sync
            try {
              const deductionsRef = collection(this.firestore, 'inventoryTracking');
              const sanitizedDeduction = this.sanitizeForFirestore(deductionDoc);
              const cleanedDoc = this.removeUndefinedFields(sanitizedDeduction);
              await addDoc(deductionsRef, cleanedDoc);
              console.log(`📝 Created deduction log: batch=${deduction.batchId}, qty=${deduction.deductedQty}, cost=₱${deduction.costPrice}`);
            } catch (error) {
              console.warn(`⚠️ Failed to create deduction log (will retry via Firestore persistence):`, error);
              // Firestore offline persistence will queue this automatically
            }
        }

        if (remainingQty > 0) {
          console.warn(`⚠️ Insufficient stock for product ${it.productId}. Short by ${remainingQty} units.`);
          errors.push({
            productId: it.productId,
            error: `Insufficient stock. Short by ${remainingQty} units.`
          });
        }

        // Calculate weighted average cost from all batches used
        // If no batches, use product's costPrice
        const product = this.productService.getProduct(it.productId);
        let totalCost = 0;
        let actualCost = 0;
        
        if (batchDeductions.length > 0) {
          batchDeductions.forEach((d, idx) => {
            const batchTotal = d.costPrice * d.deductedQty;
            totalCost += batchTotal;
          });
          actualCost = totalCost / it.quantity;
          // If batches had zero cost, fall back to item costPrice
          if (actualCost <= 0 && (it.costPrice ?? 0) > 0) {
            actualCost = it.costPrice!;
          }
        } else {
          // No batches - prefer costPrice already on the item (from CartItem),
          // then fall back to a Firestore product read.
          if ((it.costPrice ?? 0) > 0) {
            actualCost = it.costPrice!;
          } else {
            try {
              const productRef = doc(this.firestore, 'products', it.productId);
              const productSnap = await getDoc(productRef);
              if (productSnap.exists()) {
                const productData = productSnap.data();
                actualCost = Number(productData?.['costPrice'] || 0);
              }
            } catch (error) {
              console.warn(`⚠️ Failed to fetch product costPrice for tracking:`, error);
            }
          }
        }

        // Step 4: Create ordersSellingTracking record with actual cost
        const docData: OrdersSellingTrackingDoc = {
          companyId: ctx.companyId,
          storeId: ctx.storeId,
          orderId: ctx.orderId,
          invoiceNumber: ctx.invoiceNumber || '',
          customerId: ctx.customerId || '',
          batchNumber: (it as any).batchNumber || 1,
          createdAt: new Date(),
          createdBy: ctx.cashierId,
          uid: ctx.cashierId,
          status: trackingStatus,

          orderDetailsId: (it as any).orderDetailsId || undefined,
          productId: it.productId,
          itemCode: it.itemCode,
          productName: it.productName,
          productCode: (it as any).productCode || undefined,
          skuId: it.skuId || (it as any).sku || undefined,
          cost: actualCost, // Actual weighted average cost from batches
          price: it.unitPrice,
          quantity: it.quantity,
          discount: it.discount ?? 0,
          discountType: it.discountType ?? 'none',
          vat: it.vat ?? 0,
          total: it.lineTotal,
          isVatExempt: !!(it.isVatExempt),
          runningBalanceTotalStock: productTotalStock,  // Capture product's totalStock at transaction time
          isStockTracked: productIsStockTracked,  // Track if product stock is tracked

          // Product classification — prefer item values (from CartItem), fall back to product service
          category: product?.category,
          tagLabels: it.tagLabels ?? product?.tagLabels,
          tags: it.tags ?? product?.tags,

          cashierId: ctx.cashierId,
          cashierEmail: ctx.cashierEmail,
          cashierName: ctx.cashierName,
          version: environment.version,
          number: (it as any).number || undefined,
          
          // Mark as offline-created if offline
          ...(isOffline ? { _offlineCreated: true, _offlineId: ctx.orderId } : {})
        } as OrdersSellingTrackingDoc;

        // Use Firestore directly for automatic offline sync (same as inventoryTracking)
        try {
          const trackingRef = collection(this.firestore, colName);
          const cleanedDoc = this.removeUndefinedFields(docData as any);
          await addDoc(trackingRef, cleanedDoc);
          processedSaleKeys.add(saleItemKey);
          tracked++;
          console.log(`📝 Created tracking log for product ${it.productId}, qty=${it.quantity}`);
        } catch (error) {
          console.warn(`⚠️ Failed to create tracking log (will retry via Firestore persistence):`, error);
          // Firestore offline persistence will queue this automatically
        }

        // Step 5: Update product totalStock
        // Step 5: Update product totalStock — only for stock-tracked products
        if (isStockTracked) {
          const productRef = doc(this.firestore, 'products', it.productId);
          let previousTotalStock = 0;
          let updatedTotalStock = 0;
          const stockUpdatedAt = new Date();

          await runTransaction(this.firestore, async transaction => {
            const productSnapshot = await transaction.get(productRef);
            if (!productSnapshot.exists()) {
              throw new Error(`Product ${it.productId} not found while updating stock`);
            }

            const productData = productSnapshot.data() as any;
            previousTotalStock = Number(productData.totalStock || 0);
            updatedTotalStock = Math.max(0, previousTotalStock - it.quantity);

            transaction.update(productRef, {
              totalStock: updatedTotalStock,
              lastUpdated: stockUpdatedAt,
              updatedAt: stockUpdatedAt,
              updatedBy: ctx.cashierId
            });
          });

          this.productService.applyLocalPatch(it.productId, {
            totalStock: updatedTotalStock,
            lastUpdated: stockUpdatedAt,
            updatedAt: stockUpdatedAt,
            updatedBy: ctx.cashierId
          } as any);

          console.log(`✅ Adjusted product ${it.productId} stock: ${previousTotalStock} -> ${updatedTotalStock}`);
          adjusted++;
        } else {
          console.log(`⏭️ Skipping stock deduction for non-tracked product ${it.productId}`);
        }

      } catch (e) {
        console.error(`❌ Error processing product ${it.productId}:`, e);
        errors.push({ productId: it.productId, error: e });
      }

    }

    return { success: errors.length === 0, tracked, adjusted, errors };
  }

  /**
   * Fetch tracking entries for an order directly from Firestore as a fallback when Cloud Function is unavailable.
   */
  async fetchTrackingEntries(orderId: string): Promise<any[]> {
    const results: any[] = [];
    try {
      const q = query(collection(this.firestore, 'ordersSellingTracking'), where('orderId', '==', orderId));
      const snaps = await getDocs(q as any);
      for (const snapshot of snaps?.docs ?? []) {
        const data = snapshot.data() as Record<string, any>;
        results.push({ id: snapshot.id, ...data });
      }
    } catch {
      // Return locally queued tracking rows below when offline.
    }

    try {
      const pending = await this.offlineDocService.getPendingDocuments();
      for (const entry of pending) {
        if (entry.collectionName !== 'ordersSellingTracking' || entry.data?.orderId !== orderId) continue;
        if (results.some(result => result.id === entry.id)) continue;
        results.push({ id: entry.id, ...entry.data });
      }
    } catch {
      // Remote tracking rows remain usable if local storage cannot be read.
    }

    return results.map(entry => {
      const product = this.productService.getProduct(entry.productId);
      return {
        ...entry,
        productName: entry.productName || product?.productName || '',
        skuId: entry.skuId || product?.skuId || undefined,
        createdAt: toDateValue(entry.createdAt) || undefined,
        updatedAt: toDateValue(entry.updatedAt) || undefined,
        cashierId: entry.cashierId || entry.createdBy
      };
    });
  }

  async getTrackingSummary(
    companyId: string,
    storeId: string,
    status: string,
    startDate?: Date,
    endDate?: Date
  ): Promise<{ amount: number; qty: number }> {
    try {
      const constraints: any[] = [
        where('companyId', '==', companyId),
        ...(storeId && storeId !== 'all' ? [where('storeId', '==', storeId)] : []),
        where('status', '==', status)
      ];

      let q: any = query(collection(this.firestore, 'ordersSellingTracking'), ...constraints);
      if (startDate && endDate) {
        q = query(
          q,
          where('createdAt', '>=', startDate),
          where('createdAt', '<=', endDate),
          orderBy('createdAt', 'asc')
        );
      }

      const snaps = await getDocs(q);
      if (!snaps || snaps.empty) {
        return { amount: 0, qty: 0 };
      }

      let amount = 0;
      let qty = 0;
      snaps.docs.forEach(docSnap => {
        const data: any = docSnap.data();
        amount += Number(data.total || data.amount || 0);
        qty += Number(data.quantity || data.qty || 0);
      });

      return { amount, qty };
    } catch (e) {
      console.warn('getTrackingSummary failed', e);
      return { amount: 0, qty: 0 };
    }
  }

  async getOutstandingUnpaidSummary(
    companyId: string,
    storeId: string,
    startDate?: Date,
    endDate?: Date
  ): Promise<{ amount: number; qty: number; recoveredAmount: number; recoveredQty: number }> {
    try {
      const constraints: any[] = [
        where('companyId', '==', companyId),
        ...(storeId && storeId !== 'all' ? [where('storeId', '==', storeId)] : []),
        where('status', 'in', ['unpaid', 'recovered'])
      ];

      let q: any = query(collection(this.firestore, 'ordersSellingTracking'), ...constraints);
      if (startDate && endDate) {
        q = query(
          q,
          where('createdAt', '>=', startDate),
          where('createdAt', '<=', endDate),
          orderBy('createdAt', 'asc')
        );
      }

      const snaps = await getDocs(q);
      if (!snaps || snaps.empty) {
        return { amount: 0, qty: 0, recoveredAmount: 0, recoveredQty: 0 };
      }

      const orderTotals = new Map<string, { unpaidAmount: number; unpaidQty: number; recoveredAmount: number; recoveredQty: number }>();
      snaps.docs.forEach(docSnap => {
        const data: any = docSnap.data();
        const orderId = String(data.orderId || '').trim();
        if (!orderId) return;

        const status = String(data.status || '').toLowerCase();
        const amount = Number(data.total || data.amount || 0);
        const qty = Number(data.quantity || data.qty || 0);
        const existing = orderTotals.get(orderId) || { unpaidAmount: 0, unpaidQty: 0, recoveredAmount: 0, recoveredQty: 0 };

        if (status === 'unpaid') {
          existing.unpaidAmount += amount;
          existing.unpaidQty += qty;
        } else if (status === 'recovered') {
          existing.recoveredAmount += amount;
          existing.recoveredQty += qty;
        }

        orderTotals.set(orderId, existing);
      });

      // Tracking documents retain the unpaid history after payment. Resolve each
      // order's current status so settled orders are not still shown as unpaid.
      const currentStatuses = new Map<string, string>();
      await Promise.all(Array.from(orderTotals.keys()).map(async (orderId) => {
        try {
          const orderSnap = await getDoc(doc(this.firestore, 'orders', orderId));
          if (orderSnap.exists()) {
            currentStatuses.set(orderId, String((orderSnap.data() as any).status || '').toLowerCase());
            return;
          }

          // Some imported/API orders keep their identifier in an orderId field
          // instead of using it as the Firestore document ID.
          const orderQuery = query(
            collection(this.firestore, 'orders'),
            where('companyId', '==', companyId),
            ...(storeId && storeId !== 'all' ? [where('storeId', '==', storeId)] : []),
            where('orderId', '==', orderId),
            limit(1)
          );
          const orderQuerySnapshot = await getDocs(orderQuery as any);
          const matchingOrder = orderQuerySnapshot.docs[0];
          if (matchingOrder) {
            currentStatuses.set(orderId, String((matchingOrder.data() as any).status || '').toLowerCase());
          }
        } catch (error) {
          console.warn(`Unable to resolve current status for order ${orderId}:`, error);
        }
      }));

      let outstandingAmount = 0;
      let outstandingQty = 0;
      let recoveredAmount = 0;
      let recoveredQty = 0;

      orderTotals.forEach((totals, orderId) => {
        const currentStatus = currentStatuses.get(orderId);
        if (currentStatus === 'unpaid') {
          outstandingAmount += totals.unpaidAmount;
          outstandingQty += 1;
        } else if (currentStatus === 'recovered') {
          recoveredAmount += totals.recoveredAmount;
          recoveredQty += 1;
        } else if (!currentStatus) {
          // Preserve the historical calculation if the order document is unavailable.
          recoveredAmount += totals.recoveredAmount;
          recoveredQty += totals.recoveredQty;
          outstandingAmount += Math.max(0, totals.unpaidAmount - totals.recoveredAmount);
          outstandingQty += Math.max(0, totals.unpaidQty - totals.recoveredQty);
        }
      });

      return {
        amount: outstandingAmount,
        qty: outstandingQty,
        recoveredAmount,
        recoveredQty
      };
    } catch (e) {
      console.warn('getOutstandingUnpaidSummary failed', e);
      return { amount: 0, qty: 0, recoveredAmount: 0, recoveredQty: 0 };
    }
  }

  async getUnpaidSummary(
    companyId: string,
    storeId: string,
    startDate?: Date,
    endDate?: Date
  ): Promise<{ amount: number; qty: number }> {
    return this.getTrackingSummary(companyId, storeId, 'unpaid', startDate, endDate);
  }

  /**
   * Get top products ordered by number of completed tracking records.
   * Returns an array of { productId, productName, skuId, completedCount } sorted desc.
   */
  async getTopProductsCompletedCounts(
    companyId: string,
    storeId?: string,
    topN: number = 100,
    startDate?: Date,
    endDate?: Date
  ): Promise<{ productId: string; productName: string; skuId: string; completedCount: number }[]> {
    try {
      // Step 1: fetch topN product documents (most recently updated first)
      // Build product query: include storeId when provided, otherwise query by company only
      let productsQ: any;
      if (storeId && storeId !== 'all') {
        productsQ = query(
          collection(this.firestore, 'products'),
          where('companyId', '==', companyId),
          where('storeId', '==', storeId),
          orderBy('updatedAt', 'desc'),
          limit(topN)
        );
      } else {
        productsQ = query(
          collection(this.firestore, 'products'),
          where('companyId', '==', companyId),
          orderBy('updatedAt', 'desc'),
          limit(topN)
        );
      }

      const productSnaps: any = await getDocs(productsQ as any);
      const results: { productId: string; productName: string; skuId: string; completedCount: number }[] = [];

      for (const p of productSnaps.docs) {
        const pdata: any = p.data() || {};
        const productId = p.id;
        const productName = pdata.productName || pdata.name || '';
        const skuId = pdata.skuId || pdata.skuId || '';

        // Step 2: aggregate completed count for this product
        // Build orders query, include storeId filter only when provided
        let ordersQ: any;
        const dateFilters = startDate && endDate
          ? [where('createdAt', '>=', startDate), where('createdAt', '<=', endDate)]
          : [];
        if (storeId && storeId !== 'all') {
          ordersQ = query(
            collection(this.firestore, 'ordersSellingTracking'),
            where('companyId', '==', companyId),
            where('storeId', '==', storeId),
            where('productId', '==', productId),
            where('status', '==', 'completed'),
            ...dateFilters
          );
        } else {
          ordersQ = query(
            collection(this.firestore, 'ordersSellingTracking'),
            where('companyId', '==', companyId),
            where('productId', '==', productId),
            where('status', '==', 'completed'),
            ...dateFilters
          );
        }

        let completedCount = 0;
        try {
          const aggSnap: any = await getAggregateFromServer(ordersQ as any, { count: count() } as any);
          completedCount = Number(aggSnap.data().count || 0);
        } catch (e) {
          // If aggregation fails (indexing or unsupported), fallback to fetching docs
          try {
            const fallbackFilters = [
              where('companyId', '==', companyId),
              ...(storeId && storeId !== 'all' ? [where('storeId', '==', storeId)] : []),
              where('productId', '==', productId),
              where('status', '==', 'completed')
            ];
            const fallbackQuery = query(collection(this.firestore, 'ordersSellingTracking'), ...fallbackFilters);
            const snaps = await getDocs(fallbackQuery as any);
            completedCount = (snaps?.docs || []).filter((trackingDoc: any) => {
              if (!startDate || !endDate) return true;
              const createdAt = trackingDoc.data()?.createdAt;
              const date = createdAt?.toDate ? createdAt.toDate() : createdAt instanceof Date ? createdAt : new Date(createdAt);
              return !Number.isNaN(date.getTime()) && date >= startDate && date <= endDate;
            }).length;
          } catch (e2) {
            completedCount = 0;
          }
        }

        console.log(`getTopProductsCompletedCounts: product=${productId} name=${productName} completedCount=${completedCount}`);
        results.push({ productId, productName, skuId, completedCount });
      }

      // sort desc by completedCount
      results.sort((a, b) => b.completedCount - a.completedCount);
      return results;
    } catch (err) {
      console.warn('getTopProductsCompletedCounts error', err);
      return [];
    }
  }

  async getTopProductsCounts(companyId: string, storeId: string, maxResults: number, date: Date = new Date()): Promise<any[]> {
    try {
      // For more lenient date filtering, use a 30-day window ending on the specified date
      // This ensures we show products even if orders are a few days old
      const endOfDay = new Date(date.getFullYear(), date.getMonth(), date.getDate(), 23, 59, 59, 999);
      const startOfRange = new Date(endOfDay);
      startOfRange.setDate(startOfRange.getDate() - 30); // Last 30 days
      
      // Query active ordersSellingTracking records filtered by company and store.
      // Note: We fetch records and filter by date in memory to avoid complex index requirements
      let q: any;
      if (storeId && storeId !== 'all') {
        q = query(
          collection(this.firestore, 'ordersSellingTracking'),
          where('companyId', '==', companyId),
          where('storeId', '==', storeId),
          where('status', '==', 'open')
        );
      } else {
        q = query(
          collection(this.firestore, 'ordersSellingTracking'),
          where('companyId', '==', companyId),
          where('status', '==', 'open')
        );
      }
      
      const snaps = await getDocs(q);
      
      // Group by productId and sum quantities, with lenient date filtering
      const productMap = new Map<string, { productId: string; productName: string; skuId: string; totalQty: number }>();
      let recordsWithoutDate = 0;
      let recordsFilteredOut = 0;
      let recordsIncluded = 0;
      let recordsWithoutProductId = 0;
      
      snaps.docs.forEach(doc => {
        const data: any = doc.data();
        
        // Lenient date filtering - include records without dates or within the 30-day window
        const createdAt = data.createdAt?.toDate ? data.createdAt.toDate() : (data.createdAt instanceof Date ? data.createdAt : null);
        
        if (!createdAt) {
          // Include records without a createdAt date
          recordsWithoutDate++;
        } else if (createdAt < startOfRange || createdAt > endOfDay) {
          // Skip records outside the 30-day range
          recordsFilteredOut++;
          return;
        }
        
        recordsIncluded++;
        
        const productId = data.productId || '';
        const productName = data.productName || data.name || '';
        const skuId = data.skuId || data.sku || '';
        const quantity = Number(data.quantity || data.qty || 1);
        
        if (productId) {
          const existing = productMap.get(productId);
          if (existing) {
            existing.totalQty += quantity;
            // Update name/sku if not set
            if (!existing.productName && productName) existing.productName = productName;
            if (!existing.skuId && skuId) existing.skuId = skuId;
          } else {
            productMap.set(productId, { productId, productName, skuId, totalQty: quantity });
          }
        } else {
          recordsWithoutProductId++;
        }
      });
      
      // Fallback: If skuId is missing, fetch from products collection
      for (const [productId, productData] of productMap.entries()) {
        if (!productData.skuId && productId) {
          const product = this.productService.getProduct(productId);
          if (product?.skuId) {
            productData.skuId = product.skuId;
          }
        }
      }
      
      // Convert to array, filter out 0 qty, sort by totalQty desc, and limit
      const results = Array.from(productMap.values())
        .filter(p => p.totalQty > 0)
        .sort((a, b) => b.totalQty - a.totalQty)
        .slice(0, maxResults)
        .map(p => ({
          productId: p.productId,
          productName: p.productName,
          skuId: p.skuId,
          count: p.totalQty
        }));
      
      return results;
    } catch (err) {
      console.warn('getTopProductsCounts error', err);
      return [];
    }
  }

  startOfDayUTC(date: Date): Timestamp {
  return Timestamp.fromDate(
    new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), 0, 0, 0, 0))
  );
}

 endOfDayUTC(date: Date): Timestamp {
  return Timestamp.fromDate(
    new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), 23, 59, 59, 999))
  );
}
  /**
   * Fetch all completed tracking records for a store and date range.
   * Returns an array of OrdersSellingTrackingDoc.
   */
  async getTrackedItemsForStoreAndDateRange(
    companyId: string,
    storeId: string,
    startDate: Date,
    endDate: Date
  ): Promise<OrdersSellingTrackingDoc[]> {
    try {
      const q = query(
        collection(this.firestore, 'ordersSellingTracking'),
        where('companyId', '==', companyId),
        where('storeId', '==', storeId),
        where('status', 'in', ['completed', 'open']),
        where('createdAt', '>=', this.startOfDayUTC(startDate)),
        where('createdAt', '<=', this.endOfDayUTC(endDate))
      );
//  const q = query(
//         collection(this.firestore, 'ordersSellingTracking'),
//         where('companyId', '==', companyId),
//         where('storeId', '==', storeId),
//         where('status', 'in', ['completed', 'open']),
//         where('createdAt', '>=', Timestamp.fromDate(this.startOfDay(startDate))),
//         where('createdAt', '<=', Timestamp.fromDate(this.endOfDay(endDate)))
//       );


      const snaps = await getDocs(q as any);
      const results: OrdersSellingTrackingDoc[] = [];
      for (const docSnap of snaps.docs) {
        const data: any = docSnap.data();
        // Filter by date range (createdAt)
        let createdAt: Date | null = null;
        if (data.createdAt?.toDate) createdAt = data.createdAt.toDate();
        else if (data.createdAt instanceof Date) createdAt = data.createdAt;
        else if (typeof data.createdAt === 'string' || typeof data.createdAt === 'number') createdAt = new Date(data.createdAt);
        if (createdAt && (createdAt < startDate || createdAt > endDate)) continue;
        results.push({ ...data, id: docSnap.id } as OrdersSellingTrackingDoc);
      }
      return results;
    } catch (err) {
      console.warn('getTrackedItemsForStoreAndDateRange error', err);
      return [];
    }
  }

  /**
   * Bulk backfill category, skuId, tagLabels, tags in ordersSellingTracking by matching productId to products docId.
   * Can be called from admin or any component for a one-time data migration.
   */
  public async bulkBackfillOrderSellingTrackingProductFields(): Promise<void> {
    const trackingCol = collection(this.firestore, 'ordersSellingTracking');
    const trackingSnaps = await getDocs(trackingCol);
    const updates: Promise<any>[] = [];
    let updatedCount = 0;

    const productsCol = collection(this.firestore, 'products');
    const productsSnaps = await getDocs(productsCol);
    const productMap = new Map<string, any>();
    productsSnaps.forEach(docSnap => {
      productMap.set(docSnap.id, docSnap.data());
    });

    trackingSnaps.forEach(docSnap => {
      const data = docSnap.data();
      const product = productMap.get(data['productId']);
      if (product) {
        const updateFields: any = {};
        if (product.category !== undefined) updateFields.category = product.category;
        if (product.skuId !== undefined) updateFields.skuId = product.skuId;
        if (product.tagLabels !== undefined) updateFields.tagLabels = product.tagLabels;
        if (product.tags !== undefined) updateFields.tags = product.tags;
        if (Object.keys(updateFields).length > 0) {
          updateFields.updatedAt = Timestamp.now();
          const ref = doc(this.firestore, 'ordersSellingTracking', docSnap.id);
          updates.push(updateDoc(ref, updateFields).then(() => { updatedCount++; }));
        }
      }
    });

    await Promise.all(updates);
  }

  /**
   * Backfill ordersSellingTracking documents for orders that have NO tracking entries at all.
   * Scoped to a specific store so it never contaminates other stores.
   *
   * Rules:
   *  - 'cancelled' orders  → 1 'completed' doc + 1 'cancelled' doc per item
   *  - all other statuses  → 1 doc per item with the mapped tracking status
   *
   * Returns counts of created / skipped docs and any errors encountered.
   */
  public async backfillMissingOrderTracking(
    storeId: string,
    companyId: string,
    orders: any[]
  ): Promise<{ created: number; skipped: number; errors: any[] }> {
    let created = 0;
    let skipped = 0;
    const errors: any[] = [];

    if (!storeId || !companyId || !orders.length) return { created, skipped, errors };

    // Step 1: Collect all orderIds that already have tracking docs for this store
    const trackedOrderIds = new Set<string>();
    try {
      const q = query(
        collection(this.firestore, 'ordersSellingTracking'),
        where('storeId', '==', storeId)
      );
      const snap = await getDocs(q as any);
      snap.docs.forEach(d => {
        const data = d.data() as any;
        if (data.orderId) trackedOrderIds.add(data.orderId);
      });
    } catch (e) {
      errors.push({ id: 'query-tracked', error: String(e) });
      return { created, skipped, errors };
    }

    // Step 2: For each order missing from the tracking set, recreate docs from orderDetails
    for (const order of orders) {
      const orderId = (order as any).orderId || order.id || '';
      if (!orderId) { skipped++; continue; }
      if (trackedOrderIds.has(orderId)) { skipped++; continue; }

      // Fetch line items from orderDetails
      let items: any[] = [];
      try {
        const detailsQ = query(
          collection(this.firestore, 'orderDetails'),
          where('orderId', '==', orderId)
        );
        const detailsSnap = await getDocs(detailsQ as any);
        items = detailsSnap.docs.flatMap(d => {
          const data: any = d.data();
          return data.items || [];
        });
      } catch (e) {
        errors.push({ id: `fetch-items-${orderId}`, error: String(e) });
        skipped++;
        continue;
      }

      if (!items.length) { skipped++; continue; }

      const orderStatus: string = ((order.status || 'completed') as string).toLowerCase();
      const cashierId = order.assignedCashierId || order.cashierId || order.createdBy || 'system';
      const orderDate =
        order.createdAt instanceof Date
          ? order.createdAt
          : order.createdAt
          ? new Date(order.createdAt)
          : new Date();
      const invoiceNumber: string = order.invoiceNumber || '';

      let itemIdx = 0;
      for (const item of items) {
        const productId: string = item.productId || '';
        if (!productId) { itemIdx++; continue; }

        const quantity = Number(item.quantity || item.qty || 0);
        const price = Number(item.price || item.unitPrice || 0);
        const total = Number(item.total || item.lineTotal || item.totalAmount || price * quantity);
        const discount = Number(item.discount || 0);
        const discountType: string = item.discountType || 'none';
        const vat = Number(item.vat || item.vatAmount || 0);
        const isVatExempt = !!(item.isVatExempt || item.isVatExempted);
        const productName: string = item.productName || item.name || '';
        const productCode: string = item.productCode || item.code || '';
        const skuId: string = item.skuId || item.sku || item.SKU || '';

        // Cost: prefer item-level value, otherwise fall back to products.costPrice
        let cost = Number(item.cost || item.costPrice || 0);
        if (!cost) {
          try {
            const productSnap = await getDoc(doc(this.firestore, 'products', productId) as any);
            if (productSnap.exists()) {
              cost = Number((productSnap.data() as any)?.costPrice || 0);
            }
          } catch (_) { /* non-fatal — cost stays 0 */ }
        }

        const baseDoc: any = {
          companyId,
          storeId,
          orderId,
          invoiceNumber,
          batchNumber: 1,
          itemIndex: itemIdx,
          productId,
          productName,
          productCode,
          skuId,
          price,
          quantity,
          total,
          discount,
          discountType,
          vat,
          isVatExempt,
          cost,
          cashierId,
          uid: cashierId,
          createdBy: cashierId,
          updatedBy: cashierId,
          createdAt: orderDate,
          updatedAt: orderDate,
          _backfilled: true,
          version: environment.version
        };

        try {
          const colRef = collection(this.firestore, 'ordersSellingTracking');

          if (orderStatus === 'cancelled') {
            // For cancelled orders: create one 'completed' doc (the original sale)
            // and one 'cancelled' doc (the cancellation event)
            const completedRef = doc(colRef as any);
            await setDoc(completedRef as any, this.sanitizeForFirestore({ ...baseDoc, status: 'completed' }) as any);
            created++;

            const cancelledRef = doc(colRef as any);
            await setDoc(cancelledRef as any, this.sanitizeForFirestore({ ...baseDoc, status: 'cancelled' }) as any);
            created++;
          } else {
            const trackingStatus = this.mapOrderStatusToTracking(orderStatus);
            const trackingRef = doc(colRef as any);
            await setDoc(trackingRef as any, this.sanitizeForFirestore({ ...baseDoc, status: trackingStatus }) as any);
            created++;
          }
        } catch (e) {
          errors.push({ id: `create-${orderId}-${itemIdx}`, error: String(e) });
        }

        itemIdx++;
      }
    }

    return { created, skipped, errors };
  }

  /** Map an order status string to its corresponding tracking status */
  private mapOrderStatusToTracking(orderStatus: string): string {
    switch (orderStatus) {
      case 'paid':
      case 'completed': return 'completed';
      case 'cancelled':  return 'cancelled';
      case 'returned':   return 'returned';
      case 'refunded':   return 'refunded';
      case 'unpaid':     return 'unpaid';
      default:           return 'completed';
    }
  }

}
