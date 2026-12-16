import { Injectable, signal, computed, inject } from '@angular/core';
import {
  Firestore,
  collection,
  query,
  where,
  orderBy,
  limit,
  doc
} from '@angular/fire/firestore';
import { getDocs, getAggregateFromServer, count, getDoc } from 'firebase/firestore';
import { ProductService } from './product.service';
import { OfflineDocumentService } from '../core/services/offline-document.service';
import { AuthService } from './auth.service';
import { ReportPeriod } from './store-selection.service';
import { resolvePeriodDateRange } from './report-period.utils';
import { environment } from '../../environments/environment';

interface InventorySummaryApiRow {
  batchId?: string | null;
  companyId?: string | null;
  costPrice?: number | null;
  createdAt?: string | null;
  createdBy?: string | null;
  deductedAt?: string | null;
  deductedBy?: string | null;
  eventType?: string | null;
  inventoryTrackingId?: string | null;
  invoiceNumber?: string | null;
  itemCode?: string | null;
  isStockTracked?: boolean | null;
  note?: string | null;
  orderId?: string | null;
  productCode?: string | null;
  productId?: string | null;
  productName?: string | null;
  quantity?: number | null;
  refId?: string | null;
  runningBalanceTotalStock?: number | null;
  saleLineIndex?: number | null;
  saleTrackingId?: string | null;
  sellingPrice?: number | null;
  skuId?: string | null;
  stockMovement?: boolean | null;
  storeId?: string | null;
}

interface InventorySummaryApiResponse {
  success: boolean;
  storeId: string;
  from: string;
  to: string;
  count: number;
  inventory: InventorySummaryApiRow[];
}

export interface InventoryRow {
  invoiceNo: string;
  batchId?: string | null;
  date?: Date | string;
  performedBy?: string;
  productName?: string;
  productCode?: string;
  skuId?: string;
  costPrice: number;
  sellingPrice: number;
  quantity: number;
  profitPerUnit: number;
  totalGross: number;
  totalProfit: number;
  runningBalanceTotalStock: number;  // Product stock at transaction time
  remainingStock?: number;
  productId?: string;  // Product ID for querying max stock
  saleTrackingId?: string;
  eventType?: string;
  source?: 'deduction' | 'saleSnapshot' | 'orderTracking' | 'stockSnapshot';  // Source collection identifier
}

export interface InventoryPerformanceSummary {
  totalSkus: number;
  totalQuantity: number;
  totalGross: number;
  totalProfit: number;
  totalRemainingStock: number;
}

function isNonSaleInventoryEvent(eventType?: string | null): boolean {
  const normalizedEventType = (eventType || '').toLowerCase();
  return !!normalizedEventType && !['completed', 'sale'].includes(normalizedEventType);
}

function doesNotReduceOnHandStock(eventType?: string | null): boolean {
  return ['restock', 'update'].includes((eventType || '').toLowerCase());
}

export function summarizeInventoryRows(
  rows: Array<Partial<InventoryRow> & Pick<InventoryRow, 'quantity' | 'sellingPrice' | 'costPrice'>>
): InventoryPerformanceSummary {
  const bySku = new Map<string, {
    quantity: number;
    stockReduction: number;
    gross: number;
    profit: number;
    stock: number;
    computedRemainingStock: number;
    hasComputedRemainingStock: boolean;
  }>();

  for (const row of rows) {
    const sku = row.skuId || row.productId || 'unknown';
    const summary = bySku.get(sku) ?? {
      quantity: 0,
      stockReduction: 0,
      gross: 0,
      profit: 0,
      stock: 0,
      computedRemainingStock: 0,
      hasComputedRemainingStock: false
    };
    summary.quantity += row.quantity || 0;
    if (!doesNotReduceOnHandStock(row.eventType)) {
      summary.stockReduction += row.quantity || 0;
    }
    if (!isNonSaleInventoryEvent(row.eventType)) {
      summary.gross += row.totalGross ?? (row.sellingPrice || 0) * (row.quantity || 0);
      summary.profit += row.totalProfit ?? ((row.sellingPrice || 0) - (row.costPrice || 0)) * (row.quantity || 0);
    }
    summary.stock = Math.max(summary.stock, row.runningBalanceTotalStock || 0);
    if (row.remainingStock !== undefined && Number.isFinite(Number(row.remainingStock))) {
      summary.computedRemainingStock = Math.max(summary.computedRemainingStock, Number(row.remainingStock));
      summary.hasComputedRemainingStock = true;
    }
    bySku.set(sku, summary);
  }

  return {
    totalSkus: bySku.size,
    totalQuantity: Array.from(bySku.values()).reduce((sum, row) => sum + row.quantity, 0),
    totalGross: Array.from(bySku.values()).reduce((sum, row) => sum + row.gross, 0),
    totalProfit: Array.from(bySku.values()).reduce((sum, row) => sum + row.profit, 0),
    totalRemainingStock: Array.from(bySku.values())
      .reduce((sum, row) => sum + (row.hasComputedRemainingStock
        ? row.computedRemainingStock
        : row.stock - row.stockReduction), 0)
  };
}

export interface InventoryItem {
  productId: string;
  branchId?: string;
  storeId?: string;
  companyId?: string;
  quantity: number;
  minStock?: number;
  maxStock?: number;
  lastRestocked?: Date;
  updatedAt?: Date;
}

@Injectable({ providedIn: 'root' })
export class InventoryService {
  private firestore = inject(Firestore);
  private productService = inject(ProductService);
  private offlineDocService = inject(OfflineDocumentService);
  private authService = inject(AuthService);

  public rows = signal<InventoryRow[]>([]);
  public allRows = signal<InventoryRow[]>([]);
  public isLoading = signal<boolean>(false);
  public totalCount = signal<number>(0);
  public currentPage = signal<number>(1);
  public readonly pageSize = 10;
  public totalPages = computed(() => Math.max(1, Math.ceil(this.totalCount() / this.pageSize)));

  private readonly inventory = signal<InventoryItem[]>([]);
  private readonly batchCostPriceCache = new Map<string, number>();

  public totalGross = computed(() => this.rows().reduce((s, r) => s + (r.totalGross || 0), 0));
  public totalProfit = computed(() => this.rows().reduce((s, r) => s + (r.totalProfit || 0), 0));

  readonly lowStockItems = computed(() => this.inventory().filter(item => item.quantity <= (item.minStock ?? 0)));
  readonly outOfStockItems = computed(() => this.inventory().filter(item => item.quantity === 0));

  // Cache for user display names to avoid repeated queries
  private userDisplayNameCache = new Map<string, string>();

  constructor() {}

  /**
   * Get maximum runningBalanceTotalStock for a product on a specific date
   * Can query by productId or SKU
   */
  async getMaxStockForProductOnDate(
    productIdOrSku: string, 
    date: Date, 
    storeId?: string, 
    _companyId?: string,
    useSkuQuery: boolean = false
  ): Promise<number> {
    const effectiveStoreId = storeId && storeId !== 'all'
      ? storeId
      : this.authService.getCurrentPermission()?.storeId;
    if (!effectiveStoreId || effectiveStoreId === 'all') {
      throw new Error('No store selected for inventory stock lookup');
    }

    try {
      const startOfDay = new Date(date);
      startOfDay.setHours(0, 0, 0, 0);
      const endOfDay = new Date(date);
      endOfDay.setHours(23, 59, 59, 999);

      const col = collection(this.firestore, 'ordersSellingTracking');
      const filters: any[] = [
        useSkuQuery ? where('skuId', '==', productIdOrSku) : where('productId', '==', productIdOrSku),
        where('createdAt', '>=', startOfDay),
        where('createdAt', '<=', endOfDay)
      ];

      filters.push(where('storeId', '==', effectiveStoreId));

      const q = query(col, ...filters, orderBy('createdAt', 'desc'));
      const snaps = await getDocs(q as any);

      let maxStock = 0;
      snaps.docs.forEach(doc => {
        const data = doc.data() as any;
        const stock = Number(data.runningBalanceTotalStock || 0);
        if (stock > maxStock) {
          maxStock = stock;
        }
      });

      console.log('📊 Max stock query result:', { 
        query: useSkuQuery ? 'SKU' : 'productId',
        value: productIdOrSku, 
        date: date.toISOString(), 
        maxStock, 
        docsFound: snaps.docs.length 
      });
      return maxStock;
    } catch (error) {
      console.error('Error fetching max stock:', error);
      return 0;
    }
  }

  /**
   * Get user display name from Firestore users collection by UID
   */
  private async getUserDisplayName(uid: string | undefined): Promise<string | null> {
    if (!uid) return null;
    
    // Check cache first
    if (this.userDisplayNameCache.has(uid)) {
      return this.userDisplayNameCache.get(uid) || null;
    }

    try {
      const companyId = this.authService.getCurrentPermission()?.companyId;
      if (!companyId) {
        console.warn('Cannot fetch user display name without a company scope');
        return null;
      }

      const userDoc = await getDocs(query(
        collection(this.firestore, 'users'),
        where('companyId', '==', companyId),
        where('uid', '==', uid),
        limit(1)
      ) as any);

      if (!userDoc.empty) {
        const userData = userDoc.docs[0].data() as any;
        const displayName = userData?.displayName || userData?.email || uid;
        this.userDisplayNameCache.set(uid, displayName);
        return displayName;
      }
    } catch (error) {
      console.warn('Failed to fetch user display name:', error);
    }

    return null;
  }

  /**
   * Fetch and map rows from any collection with optional filters.
   * Returns mapped InventoryRow[] ordered by the collection's transaction date.
   */
  async fetchRowsFromCollection(
    collectionName: string,
    baseFilters: any[] = [],
    fetchLimit?: number,
    updatedAtRange?: { start?: Date | null; end?: Date | null }
  ): Promise<InventoryRow[]> {
    const col = collection(this.firestore, collectionName);
    const out: InventoryRow[] = [];
    const dateField = collectionName === 'inventoryTracking' ? 'deductedAt' : 'createdAt';
    try {
      const q = fetchLimit
        ? query(col, ...baseFilters, orderBy(dateField, 'desc'), limit(fetchLimit))
        : query(col, ...baseFilters, orderBy(dateField, 'desc'));
      const snaps = await getDocs(q as any);
      for (const s of snaps.docs) {
        const data: any = s.data() || {};
      const productId: string = data.productId;
      const quantity: number = Number(data.quantity || 0);
      const product = this.productService.getProduct(productId);

      const productCode = (product && product.productCode) ? product.productCode : (data.productCode || '');
      const skuId = (product && product.skuId) ? product.skuId : (data.skuId || data.sku || '');

      const batchId: string | null = data.batchId ? String(data.batchId) : null;
      // Restock/update tracking records from older clients may have written
      // unitPrice as costPrice. The batch document is authoritative.
      const costPrice = await this.resolveBatchCostPrice(
        data.eventType,
        batchId,
        Number(data.costPrice ?? 0) || 0
      );

      const sellingPrice = Number(data.sellingPrice ?? data.price ?? product?.sellingPrice ?? 0) || 0;
      const profitPerUnit = +(sellingPrice - costPrice);
      const totalGross = +(sellingPrice * quantity);
      const totalProfit = +(profitPerUnit * quantity);

      const outProductCode = (productCode && productCode.trim().length > 0) ? productCode : '';
      const outSkuId = (skuId && skuId.trim().length > 0) ? skuId : '';
      const finalProductCode = outProductCode || outSkuId ? outProductCode : productId;

      // Extract date and performedBy from inventoryDeductions data
      let deductionDate: Date | string | undefined = undefined;
      if (data.deductedAt) {
        if (typeof data.deductedAt === 'string') {
          deductionDate = data.deductedAt;
        } else if (data.deductedAt instanceof Date) {
          deductionDate = data.deductedAt;
        } else if (typeof data.deductedAt.toDate === 'function') {
          deductionDate = data.deductedAt.toDate();
        }
      }

      // Get user displayName from deductedBy (uid)
      const performedBy = await this.getUserDisplayName(data.deductedBy) || data.deductedBy || '';

      // Read runningBalanceTotalStock from Firestore (may also be stored as 'totalStock' in old documents)
      const stockValue = data.runningBalanceTotalStock ?? data.totalStock ?? 0;
      console.log('📦 From inventoryTracking:', { skuId: outSkuId, batchId, stockValue, hasRunningBalance: 'runningBalanceTotalStock' in data, hasTotalStock: 'totalStock' in data });
      
      out.push({
        invoiceNo: data.invoiceNumber || data.orderId || '',
        saleTrackingId: data.saleTrackingId,
        batchId,
        date: deductionDate,
        performedBy,
        productName: data.productName || '',
        productCode: finalProductCode,
        skuId: outSkuId,
        costPrice,
        sellingPrice,
        quantity,
        profitPerUnit,
        totalGross: isNonSaleInventoryEvent(data.eventType) ? 0 : totalGross,
        totalProfit: isNonSaleInventoryEvent(data.eventType) ? 0 : totalProfit,
        runningBalanceTotalStock: stockValue,  // Read from Firestore
        productId: productId || '',
        eventType: data.eventType,
        source: data.eventType === 'sale' ? 'saleSnapshot' : 'deduction'
      });
      }
      return out;
    } catch (err) {
      // Likely index required or other query error — fall back to a simpler query and client-side filter
      console.warn('fetchRowsFromCollection primary query failed, falling back:', err);
      // Keep fallback ordering and client-side date filtering aligned with the collection's date field.
      const fallbackFilters = baseFilters && baseFilters.length > 0 ? [baseFilters[0]] : [];
      const fallbackQ = fetchLimit
        ? query(col, ...fallbackFilters, orderBy(dateField, 'desc'), limit(fetchLimit))
        : query(col, ...fallbackFilters, orderBy(dateField, 'desc'));
      const snapsFallback = await getDocs(fallbackQ as any);
      for (const s of snapsFallback.docs) {
        const data: any = s.data() || {};
          // if updatedAtRange provided, enforce it client-side
          if (updatedAtRange && (updatedAtRange.start || updatedAtRange.end)) {
            const rawDate = data[dateField];
            if (!rawDate) continue;
            const rowDate = typeof rawDate.toDate === 'function'
              ? rawDate.toDate()
              : rawDate instanceof Date
                ? rawDate
                : new Date(rawDate);
            if (Number.isNaN(rowDate.getTime())) continue;
            if (updatedAtRange.start && rowDate < updatedAtRange.start) continue;
            if (updatedAtRange.end && rowDate > updatedAtRange.end) continue;
          }
        const productId: string = data.productId;
        const quantity: number = Number(data.quantity || 0);
        const product = this.productService.getProduct(productId);

        const productCode = (product && product.productCode) ? product.productCode : (data.productCode || '');
        const skuId = (product && product.skuId) ? product.skuId : (data.skuId || data.sku || '');

        const batchId: string | null = data.batchId ? String(data.batchId) : null;
        const costPrice = await this.resolveBatchCostPrice(
          data.eventType,
          batchId,
          Number(data.costPrice ?? 0) || 0
        );

        const sellingPrice = Number(data.sellingPrice ?? data.price ?? product?.sellingPrice ?? 0) || 0;
        const profitPerUnit = +(sellingPrice - costPrice);
        const totalGross = +(sellingPrice * quantity);
        const totalProfit = +(profitPerUnit * quantity);

        const outProductCode = (productCode && productCode.trim().length > 0) ? productCode : '';
        const outSkuId = (skuId && skuId.trim().length > 0) ? skuId : '';
        const finalProductCode = outProductCode || outSkuId ? outProductCode : productId;

        // Extract date and performedBy from inventoryTracking data
        let deductionDate: Date | string | undefined = undefined;
        if (data.deductedAt) {
          if (typeof data.deductedAt === 'string') {
            deductionDate = data.deductedAt;
          } else if (data.deductedAt instanceof Date) {
            deductionDate = data.deductedAt;
          } else if (typeof data.deductedAt.toDate === 'function') {
            deductionDate = data.deductedAt.toDate();
          }
        }

        // Get user displayName from deductedBy (uid)
        const performedBy = await this.getUserDisplayName(data.deductedBy) || data.deductedBy || '';

        // Read runningBalanceTotalStock from Firestore (may also be stored as 'totalStock' in old documents)
        const stockValue = data.runningBalanceTotalStock ?? data.totalStock ?? 0;
        console.log('📦 From inventoryTracking (fallback):', { skuId: outSkuId, batchId, stockValue, hasRunningBalance: 'runningBalanceTotalStock' in data, hasTotalStock: 'totalStock' in data });
        
        out.push({
          invoiceNo: data.invoiceNumber || data.orderId || '',
          saleTrackingId: data.saleTrackingId,
          batchId,
          date: deductionDate,
          performedBy,
          productName: data.productName || '',
          productCode: finalProductCode,
          skuId: outSkuId,
          costPrice,
          sellingPrice,
          quantity,
          profitPerUnit,
          totalGross: isNonSaleInventoryEvent(data.eventType) ? 0 : totalGross,
          totalProfit: isNonSaleInventoryEvent(data.eventType) ? 0 : totalProfit,
          runningBalanceTotalStock: stockValue,  // Read from Firestore
          productId: productId || '',
          eventType: data.eventType,
          source: data.eventType === 'sale' ? 'saleSnapshot' : 'deduction'
        });
      }
      return out;
    }
  }

  /**
   * Fetch rows from ordersSellingTracking collection (sales data)
   */
  async fetchRowsFromOrdersSellingTracking(
    baseFilters: any[] = [],
    fetchLimit?: number,
    updatedAtRange?: { start?: Date | null; end?: Date | null }
  ): Promise<InventoryRow[]> {
    console.log('🟡 fetchRowsFromOrdersSellingTracking:', { filterCount: baseFilters.length, fetchLimit });
    const col = collection(this.firestore, 'ordersSellingTracking');
    const out: InventoryRow[] = [];
    try {
      // Include completed and open status for sales (open docs are sold items pending completion)
      const statusFilter = where('status', 'in', ['completed', 'open']);
      const q = fetchLimit
        ? query(col, statusFilter, ...baseFilters, orderBy('createdAt', 'desc'), limit(fetchLimit))
        : query(col, statusFilter, ...baseFilters, orderBy('createdAt', 'desc'));
      const snaps = await getDocs(q as any);
      
      for (const s of snaps.docs) {
        const data: any = s.data() || {};
        // Skip non-stock-tracked items — no inventory deduction was done for these
        if (data.isStockTracked === false) continue;
        const productId: string = data.productId;
        const quantity: number = Number(data.quantity || 0);
        const product = this.productService.getProduct(productId);

        console.log('📦 Processing tracking doc:', {
          docId: s.id,
          dataProductId: data.productId,
          productName: data.productName,
          runningBalanceTotalStock: data.runningBalanceTotalStock,
          hasProduct: !!product,
          skuId: data.skuId || data.sku
        });

        const productCode = (product && product.productCode) ? product.productCode : (data.productCode || '');
        const skuId = (product && product.skuId) ? product.skuId : (data.skuId || data.sku || '');

        console.log('📦 After product lookup:', {
          productId: productId,
          productCode: productCode,
          skuId: skuId,
          outSkuId: skuId
        });

        // Use cost from the tracking document (field name is 'cost', not 'costPrice')
        const costPrice = Number(data.cost || data.costPrice || 0) || 0;
        const batchId: string | null = data.batchId ? String(data.batchId) : null;

        // Use price from tracking document (field name is 'price', not 'sellingPrice')
        const sellingPrice = Number(data.price || data.sellingPrice || product?.sellingPrice || 0) || 0;
        const profitPerUnit = +(sellingPrice - costPrice);
        const totalGross = +(sellingPrice * quantity);
        const totalProfit = +(profitPerUnit * quantity);

        const outProductCode = (productCode && productCode.trim().length > 0) ? productCode : '';
        const outSkuId = (skuId && skuId.trim().length > 0) ? skuId : '';
        const finalProductCode = outProductCode || outSkuId ? outProductCode : productId;

        // Extract date from createdAt
        let saleDate: Date | string | undefined = undefined;
        if (data.createdAt) {
          if (typeof data.createdAt === 'string') {
            saleDate = data.createdAt;
          } else if (data.createdAt instanceof Date) {
            saleDate = data.createdAt;
          } else if (typeof data.createdAt.toDate === 'function') {
            saleDate = data.createdAt.toDate();
          }
        }

        // Get user displayName from createdBy (uid)
        const performedBy = await this.getUserDisplayName(data.createdBy) || data.createdBy || '';

        const stockValue = data.runningBalanceTotalStock;
        console.log('🔍 OrdersSellingTracking doc data:', {
          orderId: data.orderId,
          productId: data.productId,
          productName: data.productName,
          runningBalanceTotalStock: stockValue,
          stockType: typeof stockValue,
          stockIsUndefined: stockValue === undefined,
          stockIsNull: stockValue === null,
          hasStockField: 'runningBalanceTotalStock' in data,
          allKeys: Object.keys(data)
        });

        const finalStock = stockValue || 0;
        console.log('💾 Pushing to out array with stock:', finalStock, 'for skuId:', outSkuId);

        out.push({
          invoiceNo: data.invoiceNumber || data.orderId || '',
          saleTrackingId: s.id,
          batchId,
          date: saleDate,
          performedBy,
          productName: data.productName || '',
          productCode: finalProductCode,
          skuId: outSkuId,
          costPrice,
          sellingPrice,
          quantity,
          profitPerUnit,
          totalGross,
          totalProfit,
          runningBalanceTotalStock: finalStock, 
          productId: productId,  // Include productId for max stock query
          eventType: data.eventType,
          source: 'orderTracking' as any  // Identify source
        });
      }
      return out;
    } catch (err) {
      console.warn('fetchRowsFromOrdersSellingTracking query failed, trying fallback:', err);
      // Fallback with simplified query - also include processing
      const statusFilter = where('status', 'in', ['completed', 'open']);
      const fallbackQ = fetchLimit
        ? query(col, statusFilter, orderBy('createdAt', 'desc'), limit(fetchLimit))
        : query(col, statusFilter, orderBy('createdAt', 'desc'));
      const snapsFallback = await getDocs(fallbackQ as any);
      
      for (const s of snapsFallback.docs) {
        const data: any = s.data() || {};
        
        // if updatedAtRange provided, enforce it client-side
        if (updatedAtRange && (updatedAtRange.start || updatedAtRange.end)) {
          const ca = data.createdAt;
          let createdAtDate: Date | null = null;
          if (!ca) continue;
          if (typeof ca.toDate === 'function') createdAtDate = ca.toDate();
          else if (ca instanceof Date) createdAtDate = ca as Date;
          else createdAtDate = new Date(ca);
          if (!createdAtDate) continue;
          if (updatedAtRange.start && createdAtDate < updatedAtRange.start) continue;
          if (updatedAtRange.end && createdAtDate > updatedAtRange.end) continue;
        }
        // Skip non-stock-tracked items in fallback too
        if (data.isStockTracked === false) continue;

        const productId: string = data.productId;
        const quantity: number = Number(data.quantity || 0);
        const product = this.productService.getProduct(productId);

        const productCode = (product && product.productCode) ? product.productCode : (data.productCode || '');
        const skuId = (product && product.skuId) ? product.skuId : (data.skuId || data.sku || '');

        const costPrice = Number(data.costPrice || 0) || 0;
        const batchId: string | null = data.batchId ? String(data.batchId) : null;

        const sellingPrice = Number(data.sellingPrice || product?.sellingPrice || 0) || 0;
        const profitPerUnit = +(sellingPrice - costPrice);
        const totalGross = +(sellingPrice * quantity);
        const totalProfit = +(profitPerUnit * quantity);

        const outProductCode = (productCode && productCode.trim().length > 0) ? productCode : '';
        const outSkuId = (skuId && skuId.trim().length > 0) ? skuId : '';
        const finalProductCode = outProductCode || outSkuId ? outProductCode : productId;

        let saleDate: Date | string | undefined = undefined;
        if (data.createdAt) {
          if (typeof data.createdAt === 'string') {
            saleDate = data.createdAt;
          } else if (data.createdAt instanceof Date) {
            saleDate = data.createdAt;
          } else if (typeof data.createdAt.toDate === 'function') {
            saleDate = data.createdAt.toDate();
          }
        }

        const performedBy = await this.getUserDisplayName(data.createdBy) || data.createdBy || '';

        out.push({
          invoiceNo: data.invoiceNumber || data.orderId || '',
          saleTrackingId: s.id,
          batchId,
          date: saleDate,
          performedBy,
          productCode: finalProductCode,
          skuId: outSkuId,
          costPrice,
          sellingPrice,
          quantity,
          profitPerUnit,
          totalGross,
          totalProfit,
          runningBalanceTotalStock: data.runningBalanceTotalStock || 0,
          eventType: data.eventType
        });
      }
      return out;
    }
  }

/**
 * Load rows for a given period and page (fetches from both inventoryTracking and ordersSellingTracking).
 */
async loadRowsForPeriod(period: string, page: number = 1, storeId?: string, _companyId?: string, startDate?: Date, endDate?: Date): Promise<void> {
  const effectiveStoreId = storeId && storeId !== 'all'
    ? storeId
    : this.authService.getCurrentPermission()?.storeId;
  if (!effectiveStoreId || effectiveStoreId === 'all') {
    throw new Error('No store selected for inventory report');
  }

  this.isLoading.set(true);
  this.currentPage.set(page);

  try {
    if (this.supportsInventorySummaryApiPeriod(period)) {
      try {
        const apiRows = await this.fetchInventorySummaryFromApi(period, effectiveStoreId, startDate, endDate);
        const mappedRows = await Promise.all(apiRows.map(row => this.mapInventorySummaryApiRow(row)));
        const reportRows = await this.addTodayStockSnapshots(mappedRows, period, effectiveStoreId);
        reportRows.sort((a, b) => {
          const dateA = a.date ? new Date(a.date).getTime() : 0;
          const dateB = b.date ? new Date(b.date).getTime() : 0;
          return dateB - dateA;
        });

        this.allRows.set(reportRows);
        this.totalCount.set(reportRows.length);
        const startIndex = Math.max(0, (page - 1) * this.pageSize);
        this.rows.set(reportRows.slice(startIndex, startIndex + this.pageSize));
        return;
      } catch (error) {
        console.warn(`Inventory summary API failed for ${period}; falling back to Firestore.`, error);
      }
    }

    const baseFilters: any[] = [];
    
    baseFilters.push(where('storeId', '==', effectiveStoreId));
    const now = new Date();
    let updatedAtRange: { start?: Date | null; end?: Date | null } | undefined;

    // Handle month-based periods by calculating date range
    if (period === 'this_month' || period === 'previous_month') {
      let targetMonth: Date;
      if (period === 'this_month') {
        targetMonth = new Date(now.getFullYear(), now.getMonth(), 1);
      } else {
        targetMonth = new Date(now.getFullYear(), now.getMonth() - 1, 1);
      }
      const year = targetMonth.getFullYear();
      const month = targetMonth.getMonth();
      const start = new Date(year, month, 1, 0, 0, 0, 0);
      const end = new Date(year, month + 1, 0, 23, 59, 59, 999);
      updatedAtRange = { start, end };
      // Don't convert period - we'll handle it in the filter section below
    }
    
    // Note: we intentionally do not rely on a `yearMonth` field here because historical
    // tracking documents may lack it. Instead we filter by date ranges below.

    // Create separate filters for each collection since they use different date fields
    // inventoryTracking uses 'deductedAt', ordersSellingTracking uses 'createdAt'
    const deductionFilters = [...baseFilters];
    const salesFilters = [...baseFilters];
    
    // Add date range filters with appropriate field names
    if (period === 'today' || period === 'yesterday') {
      let start: Date | null = null;
      let end: Date | null = null;
      if (period === 'today') {
        start = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
        end = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999);
      } else {
        const yesterday = new Date(now);
        yesterday.setDate(now.getDate() - 1);
        start = new Date(yesterday.getFullYear(), yesterday.getMonth(), yesterday.getDate(), 0, 0, 0, 0);
        end = new Date(yesterday.getFullYear(), yesterday.getMonth(), yesterday.getDate(), 23, 59, 59, 999);
      }
      console.log(`📅 Filtering by ${period}:`, {
        period,
        start: start?.toISOString(),
        end: end?.toISOString(),
        startLocal: start?.toString(),
        endLocal: end?.toString()
      });
      if (start && end) {
        // inventoryTracking uses 'deductedAt'
        deductionFilters.push(where('deductedAt', '>=', start));
        deductionFilters.push(where('deductedAt', '<=', end));
        // ordersSellingTracking uses 'createdAt'
        salesFilters.push(where('createdAt', '>=', start));
        salesFilters.push(where('createdAt', '<=', end));
        updatedAtRange = { start, end };
      }
    } else if (period === 'this_week' || period === 'previous_week') {
      let start: Date | null = null;
      let end: Date | null = null;
      const weekday = now.getDay();
      const mondayOffset = (weekday + 6) % 7;
      if (period === 'this_week') {
        start = new Date(now);
        start.setDate(now.getDate() - mondayOffset);
        start.setHours(0, 0, 0, 0);
        end = new Date(start);
        end.setDate(start.getDate() + 6);
        end.setHours(23, 59, 59, 999);
      } else {
        const currentWeekStart = new Date(now);
        currentWeekStart.setDate(now.getDate() - mondayOffset);
        currentWeekStart.setHours(0, 0, 0, 0);
        start = new Date(currentWeekStart);
        start.setDate(currentWeekStart.getDate() - 7);
        start.setHours(0, 0, 0, 0);
        end = new Date(start);
        end.setDate(start.getDate() + 6);
        end.setHours(23, 59, 59, 999);
      }
      console.log(`📅 Filtering by ${period}:`, { period, start: start?.toISOString(), end: end?.toISOString() });
      if (start && end) {
        deductionFilters.push(where('deductedAt', '>=', start));
        deductionFilters.push(where('deductedAt', '<=', end));
        salesFilters.push(where('createdAt', '>=', start));
        salesFilters.push(where('createdAt', '<=', end));
        updatedAtRange = { start, end };
      }
    } else if (period === 'date_range' && startDate && endDate) {
      const start = new Date(startDate);
      start.setHours(0, 0, 0, 0);
      const end = new Date(endDate);
      end.setHours(23, 59, 59, 999);
      console.log(`📅 Filtering by date range:`, { period, start: start.toISOString(), end: end.toISOString() });
      deductionFilters.push(where('deductedAt', '>=', start));
      deductionFilters.push(where('deductedAt', '<=', end));
      salesFilters.push(where('createdAt', '>=', start));
      salesFilters.push(where('createdAt', '<=', end));
      updatedAtRange = { start, end };
    } else if (period === 'this_month' || period === 'previous_month') {
      // Use the date range calculated above
      if (updatedAtRange?.start && updatedAtRange?.end) {
        deductionFilters.push(where('deductedAt', '>=', updatedAtRange.start));
        deductionFilters.push(where('deductedAt', '<=', updatedAtRange.end));
        salesFilters.push(where('createdAt', '>=', updatedAtRange.start));
        salesFilters.push(where('createdAt', '<=', updatedAtRange.end));
      }
    } else if (period) {
      // For month/year periods, create date range
      let start: Date | null = null;
      let end: Date | null = null;
      
      if (period.includes('-')) {
        // Format: YYYY-MM or YYYY-MM-DD
        const [year, month] = period.split('-').map(Number);
        if (month) {
          start = new Date(year, month - 1, 1, 0, 0, 0, 0);
          end = new Date(year, month, 0, 23, 59, 59, 999);
        }
      }
      
      if (start && end) {
        deductionFilters.push(where('deductedAt', '>=', start));
        deductionFilters.push(where('deductedAt', '<=', end));
        salesFilters.push(where('createdAt', '>=', start));
        salesFilters.push(where('createdAt', '<=', end));
        updatedAtRange = { start, end };
      }
    }
    
    // Fetch from both collections with their respective filters
    const [deductionRows, salesRows] = await Promise.all([
      this.fetchRowsFromCollection('inventoryTracking', deductionFilters, undefined, updatedAtRange),
      this.fetchRowsFromOrdersSellingTracking(salesFilters, undefined, updatedAtRange)
    ]);

    console.log(`📊 Query results for ${period}:`, {
      period,
      deductionRows: deductionRows.length,
      salesRows: salesRows.length,
      storeId: effectiveStoreId
    });

    // Build a map of productId/SKU to max stock from ordersSellingTracking
    const stockMap = new Map<string, number>();
    salesRows.forEach(row => {
      if (row.runningBalanceTotalStock && row.runningBalanceTotalStock > 0) {
        const key = row.productId || row.skuId || '';
        if (key) {
          const currentMax = stockMap.get(key) || 0;
          if (row.runningBalanceTotalStock > currentMax) {
            stockMap.set(key, row.runningBalanceTotalStock);
          }
        }
      }
    });

    console.log('📦 Stock map from ordersSellingTracking:', Object.fromEntries(stockMap));

    // Populate runningBalanceTotalStock for deduction rows from the stock map
    deductionRows.forEach(row => {
      const key = row.productId || row.skuId || '';
      if (key && stockMap.has(key)) {
        row.runningBalanceTotalStock = stockMap.get(key)!;
        console.log(`✅ Updated deduction row ${row.skuId} stock from 0 to ${row.runningBalanceTotalStock}`);
      }
    });

    // Combine both arrays
    const inventoryBackedSaleIds = new Set(
      deductionRows
        .map(row => row.saleTrackingId)
        .filter((saleTrackingId): saleTrackingId is string => !!saleTrackingId)
    );
    const unallocatedSalesRows = salesRows.filter(row =>
      !row.saleTrackingId || !inventoryBackedSaleIds.has(row.saleTrackingId)
    );
    const allRows = await this.addTodayStockSnapshots(
      [...deductionRows, ...unallocatedSalesRows],
      period,
      storeId
    );
    
    // Sort by date descending
    allRows.sort((a, b) => {
      const dateA = a.date ? (a.date instanceof Date ? a.date : new Date(a.date)) : new Date(0);
      const dateB = b.date ? (b.date instanceof Date ? b.date : new Date(b.date)) : new Date(0);
      return dateB.getTime() - dateA.getTime();
    });

    this.allRows.set(allRows);
    this.totalCount.set(allRows.length);

    const startIndex = Math.max(0, (page - 1) * this.pageSize);
    const pageItems = allRows.slice(startIndex, startIndex + this.pageSize);
    this.rows.set(pageItems);
  } catch (e) {
    console.error('InventoryService.loadRowsForPeriod failed:', e);
    this.rows.set([]);
    this.allRows.set([]);
    this.totalCount.set(0);
  } finally {
    this.isLoading.set(false);
  }
}

  private supportsInventorySummaryApiPeriod(period: string): boolean {
    return ['today', 'yesterday', 'this_week', 'previous_week'].includes(period);
  }

  private async addTodayStockSnapshots(
    rows: InventoryRow[],
    period: string,
    storeId?: string
  ): Promise<InventoryRow[]> {
    if (period !== 'today' || !storeId) return rows;

    let storeProducts = this.productService.getProducts().filter(product => product.storeId === storeId);
    if (storeProducts.length === 0) {
      await this.productService.loadProducts(storeId);
      storeProducts = this.productService.getProducts().filter(product => product.storeId === storeId);
    }

    const productsWithActivity = new Set(rows.map(row => row.productId).filter((id): id is string => !!id));
    const snapshotDate = new Date();
    const snapshots: InventoryRow[] = storeProducts
      .filter(product => product.isStockTracked === true && !!product.id && !productsWithActivity.has(product.id))
      .map(product => ({
        invoiceNo: '',
        batchId: `stock-snapshot:${product.id}`,
        date: snapshotDate,
        performedBy: '',
        productName: product.productName || '',
        productCode: product.productCode || product.skuId || product.id || '',
        skuId: product.skuId || product.id || '',
        costPrice: Number(product.costPrice ?? 0),
        sellingPrice: Number(product.sellingPrice ?? 0),
        quantity: 0,
        profitPerUnit: 0,
        totalGross: 0,
        totalProfit: 0,
        runningBalanceTotalStock: Number(product.totalStock ?? 0),
        remainingStock: Number(product.totalStock ?? 0),
        productId: product.id,
        eventType: 'stock_snapshot',
        source: 'stockSnapshot'
      }));

    return [...rows, ...snapshots];
  }

  private async fetchInventorySummaryFromApi(
    period: string,
    storeId: string,
    startDate?: Date,
    endDate?: Date
  ): Promise<InventorySummaryApiRow[]> {
    const endpoint = environment.api?.inventorySummaryApi;
    if (!endpoint) {
      throw new Error('Inventory summary API endpoint is not configured.');
    }

    await this.authService.waitForAuth();
    const token = await this.authService.getFirebaseIdToken(true);
    if (!token) {
      throw new Error('Sign in before loading inventory summary data.');
    }

    const fromInput = startDate ? this.formatLocalDateInput(startDate) : null;
    const toInput = endDate ? this.formatLocalDateInput(endDate) : null;
    const range = resolvePeriodDateRange(
      period as ReportPeriod,
      new Date(),
      fromInput,
      toInput
    );
    const from = this.formatUtcDateTimeForApi(new Date(`${range.from}T00:00:00`));
    const to = this.formatUtcDateTimeForApi(new Date(`${range.to}T23:59:59`));
    const params = new URLSearchParams({ storeId, from, to });
    const response = await fetch(`${endpoint}?${params.toString()}`, {
      headers: { Authorization: `Bearer ${token}` }
    });

    if (!response.ok) {
      throw new Error(`Inventory summary request failed: ${response.status}`);
    }

    const payload = await response.json() as InventorySummaryApiResponse;
    if (!payload.success || !Array.isArray(payload.inventory)) {
      throw new Error('Inventory summary API returned an invalid response.');
    }
    return payload.inventory;
  }

  private async mapInventorySummaryApiRow(data: InventorySummaryApiRow): Promise<InventoryRow> {
    const product = data.productId ? this.productService.getProduct(data.productId) : undefined;
    const quantity = Number(data.quantity || 0);
    const costPrice = await this.resolveBatchCostPrice(
      data.eventType,
      data.batchId || null,
      Number(data.costPrice ?? 0) || 0
    );
    const sellingPrice = Number(data.sellingPrice ?? product?.sellingPrice ?? 0);
    const productCode = data.productCode || product?.productCode || '';
    const skuId = data.skuId || product?.skuId || '';

    const isNonSaleMovement = isNonSaleInventoryEvent(data.eventType);

    return {
      invoiceNo: data.invoiceNumber || data.orderId || '',
      batchId: data.batchId || null,
      date: data.deductedAt || data.createdAt || undefined,
      performedBy: data.deductedBy || data.createdBy || '',
      productName: data.productName || '',
      productCode: productCode || skuId || data.productId || '',
      skuId,
      costPrice,
      sellingPrice,
      quantity,
      profitPerUnit: sellingPrice - costPrice,
      totalGross: isNonSaleMovement ? 0 : sellingPrice * quantity,
      totalProfit: isNonSaleMovement ? 0 : (sellingPrice - costPrice) * quantity,
      runningBalanceTotalStock: Number(data.runningBalanceTotalStock || 0),
      productId: data.productId || '',
      saleTrackingId: data.saleTrackingId || undefined,
      eventType: data.eventType || undefined,
      source: data.eventType === 'sale' ? 'saleSnapshot' : 'deduction'
    };
  }

  private async resolveBatchCostPrice(
    eventType: string | null | undefined,
    batchId: string | null | undefined,
    fallbackCostPrice: number
  ): Promise<number> {
    const event = String(eventType || '').toLowerCase();
    if (!batchId || !['restock', 'update'].includes(event)) return fallbackCostPrice;

    const cached = this.batchCostPriceCache.get(batchId);
    if (cached !== undefined) return cached;
    try {
      const batchSnap = await getDoc(doc(this.firestore, 'productInventory', batchId));
      if (batchSnap.exists()) {
        const batch = batchSnap.data() as { costPrice?: number | null };
        const costPrice = Number(batch.costPrice ?? fallbackCostPrice);
        if (Number.isFinite(costPrice)) {
          this.batchCostPriceCache.set(batchId, costPrice);
          return costPrice;
        }
      }
    } catch (error) {
      console.warn('Could not load batch cost for inventory report row:', batchId, error);
    }
    return fallbackCostPrice;
  }

  private formatLocalDateInput(date: Date): string {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  }

  private formatUtcDateTimeForApi(date: Date): string {
    const year = date.getUTCFullYear();
    const month = String(date.getUTCMonth() + 1).padStart(2, '0');
    const day = String(date.getUTCDate()).padStart(2, '0');
    const hours = String(date.getUTCHours()).padStart(2, '0');
    const minutes = String(date.getUTCMinutes()).padStart(2, '0');
    const seconds = String(date.getUTCSeconds()).padStart(2, '0');
    return `${year}${month}${day}${hours}${minutes}${seconds}`;
  }

  async loadInventory(companyId: string, storeId: string, branchId: string) {
    try {
      const inventoryRef = collection(this.firestore, `companies/${companyId}/stores/${storeId}/branches/${branchId}/inventory`);
      const querySnapshot = await getDocs(inventoryRef as any);
      const inventory = querySnapshot.docs.map(d => ({ productId: d.id, ...(d.data() as any) } as InventoryItem));
      this.inventory.set(inventory);
    } catch (error) {
      console.error('Error loading inventory:', error);
      throw error;
    }
  }

  async updateStock(
    productId: string,
    quantity: number,
    companyId?: string,
    storeId?: string,
    branchId?: string,
    isIncrement: boolean = false
  ) {
    try {
      const safeCompanyId = companyId ?? '';
      const safeStoreId = storeId ?? '';
      const safeBranchId = branchId ?? '';

      const currentItem = this.inventory().find(item => item.productId === productId);
      const newQuantity = isIncrement ? (currentItem?.quantity || 0) + quantity : quantity;

      const updateData: any = {
        quantity: newQuantity,
        updatedAt: new Date()
      };

      const collectionPath = `companies/${safeCompanyId}/stores/${safeStoreId}/branches/${safeBranchId}/inventory`;

      if (!currentItem) {
        const newItem: InventoryItem = {
          productId,
          branchId: safeBranchId,
          storeId: safeStoreId,
          companyId: safeCompanyId,
          quantity: newQuantity,
          minStock: 10,
          maxStock: 100,
          lastRestocked: new Date(),
          updatedAt: new Date()
        };
        await this.offlineDocService.updateDocument(collectionPath, productId, newItem as any);
        this.inventory.update(items => [...items, newItem]);
      } else {
        await this.offlineDocService.updateDocument(collectionPath, productId, updateData as any);
        this.inventory.update(items => items.map(item => item.productId === productId ? { ...item, ...updateData } : item));
      }
    } catch (error) {
      console.error('Error updating stock:', error);
      throw error;
    }
  }

  getProductStock(productId: string): number {
    const item = this.inventory().find(i => i.productId === productId);
    return item?.quantity || 0;
  }

  isInStock(productId: string): boolean {
    return this.getProductStock(productId) > 0;
  }

  getLowStockItems() {
    return this.lowStockItems();
  }

  getOutOfStockItems() {
    return this.outOfStockItems();
  }
}
