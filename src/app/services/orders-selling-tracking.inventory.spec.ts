import { TestBed } from '@angular/core/testing';
import { Firestore } from '@angular/fire/firestore';
import { OfflineDocumentService } from '../core/services/offline-document.service';
import { SqliteStorageService } from '../core/services/sqlite-storage.service';
import { createInventorySaleLockId } from '../interfaces/inventory-sale-lock.interface';
import { NetworkService } from '../core/services/network.service';
import { ProductService } from './product.service';
import { OrdersSellingTrackingService } from './orders-selling-tracking.service';

describe('OrdersSellingTrackingService inventory transaction', () => {
  const firestore = {} as Firestore;
  let service: OrdersSellingTrackingService;
  let reads: Array<{ ref: any; snapshot: any }>;
  let writes: Array<{ operation: string; ref: any; data?: any }>;
  let documentReferences: Map<string, any>;
  let online: boolean;
  let offlineDocuments: any[];
  let offlineDocumentUpdates: Array<{ collectionName: string; id: string; updates: any }>;
  let offlineDocumentCreations: Array<{ collectionName: string; id: string; data: any }>;

  beforeEach(async () => {
    reads = [];
    writes = [];
    online = true;
    offlineDocuments = [];
    offlineDocumentUpdates = [];
    offlineDocumentCreations = [];
    documentReferences = new Map();
    batchSnapshot.docs = [
      makeBatch('batch-new', 1, 25, '2026-01-02T00:00:00.000Z'),
      makeBatch('batch-old', 2, 30, '2026-01-01T00:00:00.000Z')
    ];

    await TestBed.configureTestingModule({
      providers: [
        OrdersSellingTrackingService,
        { provide: Firestore, useValue: firestore },
        { provide: ProductService, useValue: { getProduct: () => undefined, applyLocalPatch: () => undefined } },
        { provide: NetworkService, useValue: { isOnline: () => online } },
        { provide: SqliteStorageService, useValue: {} },
        {
          provide: OfflineDocumentService,
          useValue: {
            onDocumentSynced: () => () => undefined,
            getPendingDocuments: async () => offlineDocuments,
            createDocumentWithId: async (collectionName: string, id: string, data: any) => {
              offlineDocumentCreations.push({ collectionName, id, data });
              return id;
            },
            updateDocument: async (collectionName: string, id: string, updates: any) => {
              offlineDocumentUpdates.push({ collectionName, id, updates });
            }
          }
        }
      ]
    }).compileComponents();

    service = TestBed.inject(OrdersSellingTrackingService);
    spyOn(service as any, 'createInventoryDocumentReference').and.callFake((collectionName: string, id?: string) => {
      const key = `${collectionName}/${id || ''}`;
      if (!documentReferences.has(key)) {
        documentReferences.set(key, { collectionName, id: id || `generated-${documentReferences.size}` });
      }
      return documentReferences.get(key);
    });
    spyOn(service as any, 'createInventoryBatchQuery').and.returnValue({ queryRef: true });
    spyOn(service as any, 'getInventoryBatchReferences').and.callFake(async () =>
      batchSnapshot.docs.map(batchDoc => ({ id: batchDoc.id, ref: batchDoc.ref }))
    );
    spyOn(service as any, 'runInventoryTransaction').and.callFake(async (callback: any) => {
      const transaction = {
        get: async (ref: any) => {
          const batchDoc = batchSnapshot.docs.find(entry => entry.ref === ref);
          if (batchDoc) {
            return {
              id: batchDoc.id,
              ref: batchDoc.ref,
              exists: () => true,
              data: batchDoc.data
            };
          }
          return reads.find(entry => entry.ref === ref)?.snapshot ?? emptySnapshot;
        },
        set: (ref: any, data: any) => writes.push({ operation: 'set', ref, data }),
        update: (ref: any, data: any) => writes.push({ operation: 'update', ref, data })
      };
      return callback(transaction);
    });
    reads = [
      {
        ref: (service as any).createInventoryDocumentReference('products', 'product-1'),
        snapshot: productSnapshot
      },
      {
        ref: (service as any).createInventoryDocumentReference(
          'inventorySaleLocks',
          createInventorySaleLockId('order-1', 0, 'product-1', 'MUG-1')
        ),
        snapshot: emptySnapshot
      }
    ];
  });

  afterEach(() => {
    TestBed.resetTestingModule();
  });

  it('skips online stock validation when tracking is false or unknown', async () => {
    const errors = await service.validateOnlineCheckoutStock('company-1', 'store-1', [
      {
        productId: 'untracked-product',
        quantity: 1,
        isStockTracked: false
      },
      {
        productId: 'legacy-product',
        quantity: 1
      }
    ]);

    expect(errors).toEqual([]);
  });

  it('uses the order completion timestamp for offline sale tracking', async () => {
    online = false;
    const completedAt = new Date(Date.now() - 60_000);

    const result = await service.logSaleAndAdjustStock({
      companyId: 'company-1',
      storeId: 'store-1',
      orderId: 'order-1',
      status: 'completed',
      createdAt: completedAt,
      cashierId: 'cashier-1'
    }, [{
      productId: 'product-1',
      itemCode: 'MUG-1',
      quantity: 1,
      unitPrice: 40,
      lineTotal: 40,
      isStockTracked: false
    }]);

    expect(result.success).toBeTrue();
    expect(offlineDocumentCreations[0].data.createdAt).toBe(completedAt);
    expect(offlineDocumentCreations[0].data.updatedAt.getTime()).toBeGreaterThan(completedAt.getTime());
  });

  it('commits FIFO batch deductions, allocation audits, and the sale-line lock in one transaction', async () => {
    const completedAt = new Date(Date.now() - 60_000);
    const result = await (service as any).logSaleAndAdjustStockAtomic({
      companyId: 'company-1',
      storeId: 'store-1',
      orderId: 'order-1',
      status: 'completed',
      createdAt: completedAt,
      cashierId: 'cashier-1'
    }, [{
      productId: 'product-1',
      productCode: 'SKU-1',
      itemCode: 'MUG-1',
      quantity: 3,
      unitPrice: 40,
      lineTotal: 120,
      isStockTracked: true
    }]);

    expect(result.success).toBeTrue();
    expect(result.adjusted).toBe(1);
    expect((service as any).getInventoryBatchReferences).toHaveBeenCalledOnceWith('product-1', 'store-1');
    expect(writes.filter(write => write.operation === 'update' && write.ref.collectionName === 'productInventory').length).toBe(2);
    const allocations = writes
      .filter(write => write.ref.collectionName === 'inventoryTracking')
      .map(write => write.data);
    expect(allocations.map(entry => [entry.batchId, entry.quantity, entry.costPrice])).toEqual([
      ['batch-old', 2, 30],
      ['batch-new', 1, 25]
    ]);
    expect(allocations.every(entry => entry.isStockTracked === true)).toBeTrue();
    expect(allocations.every(entry => entry.saleLineIndex === 0 && entry.itemCode === 'MUG-1')).toBeTrue();
    expect(allocations.every(entry => entry.createdAt.getTime() > completedAt.getTime())).toBeTrue();

    const saleTracking = writes.find(write =>
      write.operation === 'set' && write.ref.collectionName === 'ordersSellingTracking'
    );
    expect(saleTracking?.data.createdAt).toBe(completedAt);
    expect(saleTracking?.data.updatedAt.getTime()).toBeGreaterThan(completedAt.getTime());

    const lock = writes.find(write =>
      write.operation === 'set' &&
      write.ref.collectionName === 'inventorySaleLocks' &&
      write.ref.id === createInventorySaleLockId('order-1', 0, 'product-1', 'MUG-1')
    );
    expect(lock?.data.quantity).toBe(3);
    expect(writes.some(write => write.operation === 'update' && write.ref.collectionName === 'products')).toBeTrue();
  });

  it('does not write anything when FIFO batches cannot fulfill the sale quantity', async () => {
    batchSnapshot.docs = [makeBatch('batch-old', 1, 30, '2026-01-01T00:00:00.000Z')];

    const result = await (service as any).logSaleAndAdjustStockAtomic({
      companyId: 'company-1',
      storeId: 'store-1',
      orderId: 'order-1',
      status: 'completed',
      cashierId: 'cashier-1'
    }, [{
      productId: 'product-1',
      productCode: 'SKU-1',
      itemCode: 'MUG-1',
      quantity: 3,
      unitPrice: 40,
      lineTotal: 120,
      isStockTracked: true
    }]);

    expect(result.success).toBeFalse();
    expect(result.errors[0].error.message).toContain('SKU-1');
    expect(result.errors[0].error.message).toContain('Product total stock: 3');
    expect(result.errors[0].error.message).toContain('active batch stock in store store-1: 1');
    expect(result.errors[0].error.message).toContain('manual reconciliation is required');
    expect(writes).toEqual([]);
  });

  it('deducts FIFO stock for the store even when the batch companyId differs', async () => {
    batchSnapshot.docs = [makeBatch('batch-other-company', 3, 30, '2026-01-01T00:00:00.000Z', 'company-2')];

    const result = await (service as any).logSaleAndAdjustStockAtomic({
      companyId: 'company-1',
      storeId: 'store-1',
      orderId: 'order-1',
      status: 'completed',
      cashierId: 'cashier-1'
    }, [{
      productId: 'product-1',
      productCode: 'SKU-1',
      itemCode: 'MUG-1',
      quantity: 3,
      unitPrice: 40,
      lineTotal: 120,
      isStockTracked: true
    }]);

    expect(result.success).toBeTrue();
    expect(result.adjusted).toBe(1);
    const batchUpdate = writes.find(write =>
      write.operation === 'update' && write.ref.collectionName === 'productInventory'
    );
    expect(batchUpdate?.data).toEqual(jasmine.objectContaining({ quantity: 0, status: 'depleted' }));
  });

  it('skips a line whose inventory lock already exists', async () => {
    const lockRef = (service as any).createInventoryDocumentReference(
      'inventorySaleLocks',
      createInventorySaleLockId('order-1', 0, 'product-1', 'MUG-1')
    );
    reads = [{ ref: lockRef, snapshot: { exists: () => true, data: () => ({}) } }];

    const result = await (service as any).logSaleAndAdjustStockAtomic({
      companyId: 'company-1',
      storeId: 'store-1',
      orderId: 'order-1',
      status: 'completed',
      cashierId: 'cashier-1'
    }, [{
      productId: 'product-1',
      itemCode: 'MUG-1',
      quantity: 1,
      unitPrice: 40,
      lineTotal: 40,
      isStockTracked: true
    }]);

    expect(result).toEqual({ success: true, tracked: 0, adjusted: 0, errors: [] });
    expect(writes).toEqual([]);
  });

  it('matches inventory ledger quantities to the exact sale line before retrying FIFO', () => {
    const quantity = (service as any).getLedgerQuantityForSaleLine([
      {
        eventType: 'completed',
        storeId: 'store-1',
        productId: 'product-1',
        saleTrackingId: 'sale-line-1',
        quantity: 1
      },
      {
        eventType: 'completed',
        storeId: 'store-1',
        productId: 'product-1',
        saleLineIndex: 0,
        itemCode: 'MUG-1',
        quantity: 2
      },
      {
        eventType: 'completed',
        storeId: 'store-1',
        productId: 'product-1',
        saleTrackingId: 'another-sale-line',
        quantity: 5
      },
      {
        eventType: 'restock',
        storeId: 'store-1',
        productId: 'product-1',
        saleTrackingId: 'sale-line-1',
        quantity: 10
      }
    ], {
      id: 'sale-line-1',
      itemIndex: 0,
      data: { storeId: 'store-1', productId: 'product-1', itemCode: 'MUG-1' }
    });

    expect(quantity).toBe(3);
  });

  it('updates queued tracking locally without querying Firestore while offline', async () => {
    online = false;
    offlineDocuments = [{
      id: 'queued-line-1',
      collectionName: 'ordersSellingTracking',
      data: { orderId: 'order-1', status: 'open', createdBy: 'cashier-1' }
    }];

    const result = await service.markOrderTrackingCompleted('order-1', 'cashier-2');

    expect(result).toEqual({ updated: 1, errors: [] });
    expect(offlineDocumentUpdates).toEqual([{
      collectionName: 'ordersSellingTracking',
      id: 'queued-line-1',
      updates: { status: 'completed', updatedBy: 'cashier-2' }
    }]);
    expect(writes).toEqual([]);
  });

  it('deducts product stock below zero and writes a sale audit for untracked sales without FIFO', async () => {
    const applyLocalPatch = spyOn(TestBed.inject(ProductService), 'applyLocalPatch');
    reads = reads.map(entry => entry.ref === (service as any).createInventoryDocumentReference('products', 'product-1')
      ? { ...entry, snapshot: { exists: () => true, data: () => ({ ...productSnapshot.data(), totalStock: 1 }) } }
      : entry);
    const result = await (service as any).logSaleAndAdjustStockAtomic({
      companyId: 'company-1',
      storeId: 'store-1',
      orderId: 'order-1',
      invoiceNumber: 'INV-1',
      status: 'completed',
      cashierId: 'cashier-1'
    }, [{
      productId: 'product-1',
      itemCode: 'SERVICE-1',
      productName: 'Service',
      quantity: 2,
      unitPrice: 55,
      lineTotal: 110,
      isStockTracked: false
    }]);

    expect(result.success).toBeTrue();
    expect(result.adjusted).toBe(1);
    expect((service as any).createInventoryBatchQuery).not.toHaveBeenCalled();
    const productUpdate = writes.find(write =>
      write.operation === 'update' && write.ref.collectionName === 'products'
    );
    expect(productUpdate?.data.totalStock).toBe(-1);
    expect(applyLocalPatch).toHaveBeenCalledWith('product-1', jasmine.objectContaining({ totalStock: -1 }));
    expect(writes.some(write =>
      write.operation === 'update' && write.ref.collectionName === 'productInventory'
    )).toBeFalse();
    expect(writes.some(write =>
      write.operation === 'set' && write.ref.collectionName === 'inventorySaleLocks'
    )).toBeTrue();

    const saleSnapshot = writes.find(write =>
      write.operation === 'set' &&
      write.ref.collectionName === 'inventoryTracking' &&
      write.data.eventType === 'sale'
    )?.data;
    expect(saleSnapshot).toEqual(jasmine.objectContaining({
      stockMovement: true,
      isStockTracked: false,
      quantity: 2,
      costPrice: 18,
      sellingPrice: 60,
      runningBalanceTotalStock: -1,
      orderId: 'order-1',
      invoiceNumber: 'INV-1',
      itemCode: 'SERVICE-1'
    }));
  });
});

const emptySnapshot = {
  exists: () => false,
  data: () => undefined
};

const productSnapshot = {
  exists: () => true,
  data: () => ({ totalStock: 3, pendingBatchDeductionQty: 0, costPrice: 18, sellingPrice: 60 })
};

const makeBatch = (
  id: string,
  quantity: number,
  costPrice: number,
  receivedAt: string,
  companyId = 'company-1'
) => ({
  id,
  ref: { collectionName: 'productInventory', id },
  data: () => ({ companyId, status: 'active', quantity, costPrice, receivedAt, totalDeducted: 0 })
});

const batchSnapshot: { docs: ReturnType<typeof makeBatch>[] } = {
  docs: []
};
