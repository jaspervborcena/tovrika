import { TestBed } from '@angular/core/testing';
import { Firestore } from '@angular/fire/firestore';
import { FirestoreSecurityService } from './firestore-security.service';
import { LoggerService } from './logger.service';
import { OfflineDocument, OfflineDocumentService } from './offline-document.service';
import { SqliteStorageService } from './sqlite-storage.service';
import { NetworkService } from './network.service';
import { createInventorySaleLockId } from '../../interfaces/inventory-sale-lock.interface';
import { OrdersSellingTrackingService } from '../../services/orders-selling-tracking.service';
import { ProductService } from '../../services/product.service';

describe('OfflineDocumentService inventory sale-line sync', () => {
  let service: OfflineDocumentService;
  let ordersSellingTrackingService: OrdersSellingTrackingService;
  let online: boolean;
  let queue: OfflineDocument[];

  beforeEach(async () => {
    online = false;
    queue = [];
    spyOnProperty(navigator, 'onLine', 'get').and.callFake(() => online);

    const sqlite = {
      getPendingDocuments: async () => queue,
      saveOfflineDocument: async (document: OfflineDocument) => {
        const index = queue.findIndex(entry =>
          entry.id === document.id && entry.collectionName === document.collectionName
        );
        if (index >= 0) queue[index] = document;
        else queue.push(document);
      },
      deleteOfflineDocument: async (id: string, collectionName: string) => {
        queue = queue.filter(entry => entry.id !== id || entry.collectionName !== collectionName);
      },
      clearOfflineDocuments: async () => { queue = []; }
    };

    await TestBed.configureTestingModule({
      providers: [
        OfflineDocumentService,
        OrdersSellingTrackingService,
        { provide: Firestore, useValue: {} },
        { provide: SqliteStorageService, useValue: sqlite },
        { provide: NetworkService, useValue: { isOnline: () => true } },
        { provide: ProductService, useValue: { getProduct: () => undefined, applyLocalPatch: () => undefined } },
        { provide: FirestoreSecurityService, useValue: { addSecurityFields: async (data: any) => data } },
        {
          provide: LoggerService,
          useValue: {
            debug: () => undefined,
            info: () => undefined,
            warn: () => undefined,
            error: () => undefined,
            dbSuccess: () => undefined,
            dbFailure: () => undefined
          }
        }
      ]
    }).compileComponents();

    service = TestBed.inject(OfflineDocumentService);
    ordersSellingTrackingService = TestBed.inject(OrdersSellingTrackingService);
    spyOn(ordersSellingTrackingService, 'processPendingInventoryForOrder')
      .and.resolveTo({ processed: 1, skipped: 0, errors: [] });
    spyOn(service as any, 'createOnlineDocumentWithId').and.resolveTo(undefined);
  });

  afterEach(() => {
    TestBed.resetTestingModule();
    localStorage.removeItem('pendingDeletes');
  });

  it('remaps the queued sale-line ID after its offline order syncs and notifies inventory processing', async () => {
    const temporaryOrderId = 'temp_orders_offline-order';
    queue.push({
      id: temporaryOrderId,
      collectionName: 'orders',
      data: { id: temporaryOrderId, total: 120 },
      isOffline: true,
      synced: false,
      createdAt: new Date(),
      uid: 'cashier-1'
    });

    await service.createDocumentWithId('ordersSellingTracking', 'old-line-id', {
      orderId: temporaryOrderId,
      itemIndex: 0,
      productId: 'product-1',
      itemCode: 'MUG-1',
      status: 'completed',
      isStockTracked: true
    }, true);

    online = true;
    const result = await service.syncOfflineDocuments();
    const syncedOrderId = queue.find(document => document.collectionName === 'orders')?.id || '';
    const expectedSaleTrackingId = createInventorySaleLockId(
      syncedOrderId,
      0,
      'product-1',
      'MUG-1'
    );
    const syncedLine = queue.find(document => document.collectionName === 'ordersSellingTracking');

    expect(result).toEqual({ synced: 2, failed: 0 });
    expect((service as any).createOnlineDocumentWithId).toHaveBeenCalledWith(
      'ordersSellingTracking',
      expectedSaleTrackingId,
      jasmine.objectContaining({ isStockTracked: true })
    );
    expect(syncedLine?.synced).toBeTrue();
    expect(syncedLine?.id).toBe(expectedSaleTrackingId);
    expect(ordersSellingTrackingService.processPendingInventoryForOrder).toHaveBeenCalledWith(syncedOrderId);
  });

  it('syncs only the selected offline invoice and its related records before inventory processing', async () => {
    const temporaryOrderId = 'temp_orders_offline-invoice';
    const unrelatedOrderId = 'temp_orders_other-invoice';
    queue.push(
      {
        id: temporaryOrderId,
        collectionName: 'orders',
        data: {
          invoiceNumber: 'INV-OFFLINE-1',
          storeId: 'store-1',
          totalAmount: 120,
          createdAt: '2026-12-20T10:00:00.000Z'
        },
        isOffline: true,
        synced: false,
        createdAt: new Date('2026-12-20T10:00:00.000Z'),
        uid: 'cashier-1'
      },
      {
        id: unrelatedOrderId,
        collectionName: 'orders',
        data: { invoiceNumber: 'INV-OFFLINE-2', storeId: 'store-1' },
        isOffline: true,
        synced: false,
        createdAt: new Date(),
        uid: 'cashier-1'
      },
      {
        id: 'detail-temp',
        collectionName: 'orderDetails',
        data: { orderId: temporaryOrderId, storeId: 'store-1', items: [] },
        isOffline: true,
        synced: false,
        createdAt: new Date(),
        uid: 'cashier-1'
      }
    );
    await service.createDocumentWithId('ordersSellingTracking', 'old-line-id', {
      orderId: temporaryOrderId,
      itemIndex: 0,
      productId: 'product-1',
      itemCode: 'MUG-1',
      status: 'completed',
      isStockTracked: true
    }, true);

    online = true;
    const result = await service.syncOfflineOrder(temporaryOrderId, 'store-1');

    const syncedOrder = queue.find(document =>
      document.collectionName === 'orders' && document.data?.invoiceNumber === 'INV-OFFLINE-1'
    );
    const relatedDetail = queue.find(document => document.collectionName === 'orderDetails');
    const saleLine = queue.find(document => document.collectionName === 'ordersSellingTracking');

    expect(result).toEqual({ synced: 3, failed: 0 });
    expect((service as any).createOnlineDocumentWithId).toHaveBeenCalledTimes(3);
    expect(syncedOrder?.synced).toBeTrue();
    expect(relatedDetail?.data.orderId).toBe(syncedOrder?.id);
    expect(saleLine?.data.orderId).toBe(syncedOrder?.id);
    expect(saleLine?.synced).toBeTrue();
    expect(syncedOrder).toBeDefined();
    expect(ordersSellingTrackingService.processPendingInventoryForOrder).toHaveBeenCalledWith(syncedOrder!.id);
    expect(queue.find(document => document.id === unrelatedOrderId)?.synced).toBeFalse();
    const syncedOrderPayload = (service as any).createOnlineDocumentWithId.calls.allArgs()
      .find((args: any[]) => args[0] === 'orders')?.[2];
    expect(syncedOrderPayload.createdAt.toISOString()).toBe('2026-12-20T10:00:00.000Z');
  });

  it('does not upload dependent records when their queued order fails to sync', async () => {
    const temporaryOrderId = 'temp_orders_failed';
    queue.push({
      id: temporaryOrderId,
      collectionName: 'orders',
      data: { invoiceNumber: 'INV-FAILED', storeId: 'store-1' },
      isOffline: true,
      synced: false,
      createdAt: new Date(),
      uid: 'cashier-1'
    });
    await service.createDocumentWithId('ordersSellingTracking', 'failed-line-id', {
      orderId: temporaryOrderId,
      itemIndex: 0,
      productId: 'product-1',
      itemCode: 'MUG-1',
      status: 'completed',
      isStockTracked: true
    }, true);
    (service as any).createOnlineDocumentWithId.and.callFake(async (collectionName: string) => {
      if (collectionName === 'orders') throw new Error('Firestore unavailable');
    });
    online = true;

    const result = await service.syncOfflineOrder(temporaryOrderId, 'store-1');

    expect(result).toEqual({ synced: 0, failed: 2 });
    expect((service as any).createOnlineDocumentWithId).toHaveBeenCalledTimes(1);
    expect(queue.find(document => document.collectionName === 'orders')?.synced).toBeFalse();
    expect(queue.find(document => document.collectionName === 'ordersSellingTracking')?.synced).toBeFalse();
    expect(ordersSellingTrackingService.processPendingInventoryForOrder).not.toHaveBeenCalled();
  });

  it('lists a synced order when related records are still waiting in SQLite', async () => {
    queue.push(
      {
        id: 'firestore-order-1',
        collectionName: 'orders',
        data: {
          invoiceNumber: 'INV-PARTIAL',
          storeId: 'store-1',
          _offlineId: 'temp_orders_original',
          totalAmount: 25
        },
        isOffline: true,
        synced: true,
        createdAt: new Date('2026-12-20T10:00:00.000Z'),
        uid: 'cashier-1'
      },
      {
        id: 'pending-line',
        collectionName: 'ordersSellingTracking',
        data: {
          orderId: 'temp_orders_original',
          storeId: 'store-1',
          itemIndex: 0,
          productId: 'product-1',
          itemCode: 'MUG-1',
          status: 'completed',
          isStockTracked: true
        },
        isOffline: true,
        synced: false,
        createdAt: new Date(),
        uid: 'cashier-1',
        syncId: createInventorySaleLockId('temp_orders_original', 0, 'product-1', 'MUG-1')
      }
    );

    const pendingOrders = await service.getPendingOfflineOrders('store-1');

    expect(pendingOrders).toEqual([jasmine.objectContaining({
      invoiceNumber: 'INV-PARTIAL',
      orderSynced: true,
      pendingDocumentCount: 1
    })]);

    online = true;
    const result = await service.syncOfflineOrder('firestore-order-1', 'store-1');
    const syncedLine = queue.find(document => document.collectionName === 'ordersSellingTracking');

    expect(result).toEqual({ synced: 1, failed: 0 });
    expect(syncedLine?.data.orderId).toBe('firestore-order-1');
    expect(syncedLine?.synced).toBeTrue();
    expect(ordersSellingTrackingService.processPendingInventoryForOrder)
      .toHaveBeenCalledWith('firestore-order-1');
  });
});
