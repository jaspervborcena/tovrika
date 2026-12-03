import { Injectable, inject } from '@angular/core';
import { AuthService } from './auth.service';
import { LoggerService } from '../core/services/logger.service';
import { environment } from '../../environments/environment';
import { Order } from '../interfaces/pos.interface';

/**
 * Detects the device's timezone and returns offset info
 * @returns Object with timezone offset in hours and timezone name
 */
export function getDeviceTimezoneInfo(): { offsetHours: number; offsetMinutes: number; name: string } {
  const now = new Date();
  const offsetMinutes = now.getTimezoneOffset();
  const offsetHours = -offsetMinutes / 60;  // Negative because getTimezoneOffset returns west as positive
  
  // Get timezone name using Intl API
  const timeZoneName = Intl.DateTimeFormat().resolvedOptions().timeZone;
  
  return {
    offsetHours,
    offsetMinutes,
    name: timeZoneName
  };
}

/**
 * Converts a date string from device's LOCAL time to UTC
 * Automatically detects the user's timezone (Philippines, US, England, etc.)
 * @param dateStr Date string in format YYYY-MM-DD (interpreted as device's local time)
 * @returns Date object representing the UTC equivalent
 */
export function convertLocalToUtc(dateStr: string): Date {
  const parts = dateStr.split('-').map(Number);
  // Create date in device's LOCAL time (this is key!)
  // The Date constructor automatically handles timezone conversion
  const localDate = new Date(parts[0], parts[1] - 1, parts[2], 0, 0, 0, 0);
  return localDate;
}

export function formatLocalDateString(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function normalizeLocalDateRange(fromDateStr: string | null | undefined, toDateStr: string | null | undefined): { from: string; to: string } {
  const normalize = (value: string | null | undefined): string | null => {
    if (!value || typeof value !== 'string') return null;
    const trimmed = value.trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return null;

    const date = new Date(`${trimmed}T00:00:00`);
    if (Number.isNaN(date.getTime())) return null;

    return formatLocalDateString(date);
  };

  const from = normalize(fromDateStr) ?? normalize(toDateStr) ?? formatLocalDateString(new Date());
  const to = normalize(toDateStr) ?? from;

  const fromDate = new Date(`${from}T00:00:00`);
  const toDate = new Date(`${to}T23:59:59.999`);

  if (fromDate.getTime() > toDate.getTime()) {
    return { from: to, to: from };
  }

  return { from, to };
}

/**
 * Converts a date range from device's LOCAL time to UTC
 * Works automatically for any timezone (Philippines UTC+8, US UTC-5, UK UTC+0, etc.)
 * @param fromDateStr Start date in format YYYY-MM-DD (device's local time)
 * @param toDateStr End date in format YYYY-MM-DD (device's local time)
 * @returns Object with start and end dates in UTC
 */
export function convertPhilippineDateRangeToUtc(fromDateStr: string, toDateStr: string): { start: Date; end: Date } {
  const { from, to } = normalizeLocalDateRange(fromDateStr, toDateStr);
  const fromParts = from.split('-').map(Number);
  const toParts = to.split('-').map(Number);

  // Create dates in device's LOCAL time
  // The Date constructor automatically handles timezone conversion internally
  const start = new Date(fromParts[0], fromParts[1] - 1, fromParts[2], 0, 0, 0, 0);
  const end = new Date(toParts[0], toParts[1] - 1, toParts[2], 23, 59, 59, 999);

  // Console log for debugging
  const tzInfo = getDeviceTimezoneInfo();
  console.log(`🌍 Device Timezone: ${tzInfo.name} (UTC${tzInfo.offsetHours >= 0 ? '+' : ''}${tzInfo.offsetHours})`);
  console.log(`📅 Local dates: ${from} to ${to}`);
  console.log(`🔄 UTC conversion: ${start.toISOString()} to ${end.toISOString()}`);

  return { start, end };
}

export function buildBigQueryRequestParams(
  storeId: string,
  from: Date,
  to: Date,
  includeAllStatus?: boolean
): URLSearchParams {
  const params = new URLSearchParams({
    storeId,
    from: formatDateForApi(from),
    to: formatDateForApi(to)
  });
  if (includeAllStatus !== undefined) {
    params.set('includeAllStatus', String(includeAllStatus));
  }
  return params;
}

export function buildSalesSummaryRequestParams(storeId: string, from: Date, to: Date): URLSearchParams {
  return new URLSearchParams({
    storeId,
    from: formatUtcDateForApi(from),
    to: formatUtcDateForApi(to)
  });
}

export interface SalesOrdersSummary {
  totalOrders: number;
  totalItems: number;
  totalSales: number;
  totalCustomers: number;
}

export interface SalesSummaryTotals extends SalesOrdersSummary {
  statusBreakdown: Array<{ status: string; count: number; amount: number; totalItems?: number; totalCustomers?: number }>;
  revenue?: { status: string; count: number; amount: number; totalItems?: number; totalCustomers?: number };
  netTotals?: { status: string; count: number; amount: number; totalItems?: number; totalCustomers?: number };
}

export interface SalesSummaryDetailsPage {
  orders: Order[];
  count: number;
  pageSize: number;
  pageNumber: number;
  hasMore: boolean;
}

const productionSalesOrdersApi = 'https://asia-east1-jasperpos-1dfd5.cloudfunctions.net/get_sales_orders_bq';

function formatDateForApi(date: Date): string {
  // Preserve the device-local date and time; Date#toISOString() would shift both to UTC.
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  const hours = String(date.getHours()).padStart(2, '0');
  const minutes = String(date.getMinutes()).padStart(2, '0');
  const seconds = String(date.getSeconds()).padStart(2, '0');
  return `${year}${month}${day}${hours}${minutes}${seconds}`;
}

function formatUtcDateForApi(date: Date): string {
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  const day = String(date.getUTCDate()).padStart(2, '0');
  const hours = String(date.getUTCHours()).padStart(2, '0');
  const minutes = String(date.getUTCMinutes()).padStart(2, '0');
  const seconds = String(date.getUTCSeconds()).padStart(2, '0');
  return `${year}${month}${day}${hours}${minutes}${seconds}`;
}

@Injectable({
  providedIn: 'root'
})
export class BigQueryService {
  private authService = inject(AuthService);
  private logger = inject(LoggerService);

  async getSalesSummaryRevenue(storeId: string, from: Date, to: Date): Promise<number | null> {
    const endpoint = environment.api?.salesSummaryApi || environment.api?.salesRevenueApi;
    return this.fetchBigQueryMetric(endpoint, storeId, from, to, [
      'totalRevenue', 'total_revenue', 'revenue', 'totalSales', 'total_sales',
      'totalAmount', 'total_amount', 'netAmount', 'net_amount', 'grossAmount', 'gross_amount',
      'total', 'amount', 'sales'
    ]);
  }

  async getSalesDashboardRevenue(storeId: string, from: Date, to: Date, includeAllStatus = false): Promise<number> {
    const amount = await this.fetchBigQueryMetric(
      environment.api?.salesRevenueApi || environment.api?.salesSummaryApi,
      storeId,
      from,
      to,
      ['totalRevenue', 'total_revenue', 'revenue', 'totalSales', 'total_sales', 'totalAmount', 'total_amount', 'netAmount', 'net_amount', 'grossAmount', 'gross_amount', 'total', 'amount', 'sales'],
      includeAllStatus
    );
    return Number(amount ?? 0);
  }

  async getSalesSummaryTotals(storeId: string, from: Date, to: Date): Promise<SalesSummaryTotals> {
    const endpoint = environment.api?.salesSummaryApi || environment.api?.salesRevenueApi;
    await this.authService.waitForAuth();
    const token = await this.authService.getFirebaseIdToken(true);

    if (!token) {
      console.warn('❌ getSalesSummaryTotals - Missing token (user not authenticated or session expired)');
      return this.emptySalesSummaryTotals();
    }
    if (!endpoint) {
      console.warn('❌ getSalesSummaryTotals - Missing endpoint (API URL not configured)');
      return this.emptySalesSummaryTotals();
    }
    if (!storeId) {
      console.warn('❌ getSalesSummaryTotals - Missing storeId');
      return this.emptySalesSummaryTotals();
    }
    if (storeId === 'all') {
      console.warn('❌ getSalesSummaryTotals - storeId is "all" (not supported for BigQuery)');
      return this.emptySalesSummaryTotals();
    }

    const params = buildSalesSummaryRequestParams(storeId, from, to);
    const urlString = `${endpoint}?${params.toString()}`;
    console.log('💰 [Revenue API Call] GET', urlString);

    const response = await fetch(urlString, {
      headers: { Authorization: `Bearer ${token}` }
    });

    if (!response.ok) {
      const errorText = await response.text();
      console.error(`❌ BigQuery sales summary totals request failed: ${response.status}`, errorText);
      throw new Error(`BigQuery sales summary totals request failed: ${response.status}`);
    }

    const payload = await response.json();
    console.log('📦 [Revenue API Response] Full payload:', JSON.stringify(payload, null, 2));
    console.log('📦 [Revenue API Response] payload:', payload);

    if (Array.isArray(payload)) {
      const rows = payload.map((row: any) => ({
        status: String(row.status ?? row.orderStatus ?? row.order_status ?? '').trim().toLowerCase(),
        count: Number(row.totalOrders ?? row.total_orders ?? row.orderCount ?? row.order_count ?? row.count ?? 0),
        amount: Number(row.totalSales ?? row.total_sales ?? row.totalAmount ?? row.total_amount ?? row.amount ?? 0),
        totalItems: Number(row.totalItems ?? row.total_items ?? row.itemCount ?? row.item_count ?? row.quantity ?? 0),
        totalCustomers: Number(row.totalCustomer ?? row.totalCustomers ?? row.total_customer ?? row.total_customers ?? 0)
      }));
      const revenueRow = rows.find(row => row.status === 'revenue');
      const completedRow = rows.find(row => ['completed', 'complete', 'paid'].includes(row.status));
      const revenue = revenueRow && (revenueRow.amount !== 0 || revenueRow.count !== 0)
        ? revenueRow
        : completedRow ?? { status: 'revenue', count: 0, amount: 0, totalItems: 0, totalCustomers: 0 };
      const netTotals = rows.find(row => row.status === 'nettotals') ?? { status: 'nettotals', count: 0, amount: 0, totalItems: 0, totalCustomers: 0 };
      const completed = rows.find(row => row.status === 'completed');
      const statusBreakdown = rows.filter(row => row.status !== 'revenue' && row.status !== 'nettotals');
      const adjustmentRows = statusBreakdown.filter(row => !['completed', 'complete', 'paid'].includes(row.status));
      const adjustmentOrders = revenueRow ? adjustmentRows.reduce((sum, row) => sum + row.count, 0) : 0;
      const adjustmentItems = revenueRow ? adjustmentRows.reduce((sum, row) => sum + row.totalItems, 0) : 0;
      const result = {
        totalSales: revenue.amount,
        totalOrders: revenue.count + adjustmentOrders,
        totalItems: revenue.totalItems + adjustmentItems,
        totalCustomers: revenue.totalCustomers || completed?.totalCustomers || 0,
        statusBreakdown,
        revenue,
        netTotals
      };
      console.log('✅ [Revenue Final Result]', result);
      return result;
    }

    console.log('📦 [Revenue API Response] payload keys:', Object.keys(payload));
    console.log('📦 [Revenue API Response] payload.data:', payload.data);
    console.log('📦 [Revenue API Response] payload.rows:', payload.rows);
    console.log('📦 [Revenue API Response] payload.result:', payload.result);
    console.log('📦 [Revenue API Response] payload.summary:', payload.summary);

    const totalSales = this.readNumericValue(payload, [
      'total_sales', 'totalSales', 'totalRevenue', 'total_revenue', 'revenue',
      'totalAmount', 'total_amount', 'grossAmount', 'gross_amount', 'amount'
    ]);
    const totalOrders = this.readNumericValue(payload, [
      'count', 'total_orders', 'totalOrders', 'orders_count', 'orderCount', 'order_count'
    ]);
    const totalItems = this.readNumericValue(payload, [
      'total_items', 'totalItems', 'items_count', 'itemCount', 'quantity', 'total_quantity'
    ]);
    const rawStatusBreakdown = this.findNestedArray(payload, [
      'statusBreakdown', 'status_breakdown', 'statuses'
    ]) ?? [];
    const rows = rawStatusBreakdown.map((row: any) => ({
      status: String(row.status ?? row.name ?? row.orderStatus ?? row.order_status ?? '').trim().toLowerCase(),
      count: Number(row.count ?? row.totalOrders ?? row.total_orders ?? row.orderCount ?? row.order_count ?? 0),
      amount: Number(row.amount ?? row.totalSales ?? row.total_sales ?? row.totalAmount ?? row.total_amount ?? 0),
      totalItems: Number(row.totalItems ?? row.total_items ?? row.itemCount ?? row.item_count ?? row.quantity ?? 0),
      totalCustomers: Number(row.totalCustomer ?? row.totalCustomers ?? row.total_customer ?? row.total_customers ?? 0)
    }));
    const revenueRow = rows.find(row => row.status === 'revenue');
    const completedRow = rows.find(row => ['completed', 'complete', 'paid'].includes(row.status));
    const revenue = revenueRow && (revenueRow.amount !== 0 || revenueRow.count !== 0)
      ? revenueRow
      : { status: 'revenue', count: Number(totalOrders ?? completedRow?.count ?? 0), amount: Number(totalSales ?? completedRow?.amount ?? 0), totalItems: Number(totalItems ?? completedRow?.totalItems ?? 0), totalCustomers: completedRow?.totalCustomers ?? 0 };
    const netTotals = rows.find(row => row.status === 'nettotals') ?? { status: 'nettotals', count: 0, amount: 0, totalItems: 0, totalCustomers: 0 };
    const completed = rows.find(row => row.status === 'completed');
    const statusBreakdown = rows.filter(row => row.status !== 'revenue' && row.status !== 'nettotals');

    const result = {
      totalSales: revenue.amount,
      totalOrders: revenue.count,
      totalItems: revenue.totalItems || 0,
      totalCustomers: revenue.totalCustomers || completed?.totalCustomers || 0,
      statusBreakdown,
      revenue,
      netTotals
    };

    console.log('✅ [Revenue Extracted] totalSales:', totalSales, 'totalOrders:', totalOrders, 'totalItems:', totalItems);
    console.log('✅ [Revenue Final Result]', result);
    return result;
  }

  private emptySalesSummaryTotals(): SalesSummaryTotals {
    return {
      totalSales: 0,
      totalOrders: 0,
      totalItems: 0,
      totalCustomers: 0,
      statusBreakdown: [],
      revenue: { status: 'revenue', count: 0, amount: 0, totalItems: 0 },
      netTotals: { status: 'nettotals', count: 0, amount: 0, totalItems: 0 }
    };
  }

  async getSalesDashboardOrders(storeId: string, from: Date, to: Date, includeAllStatus = false): Promise<Order[]> {
    console.log('📦 [Orders API] Fetching orders for storeId:', storeId);
    const rows = await this.fetchBigQueryRows<any>(
      environment.production
        ? productionSalesOrdersApi
        : environment.api?.ordersApi || environment.api?.directOrdersApi || environment.api?.salesSummaryApi,
      storeId,
      from,
      to,
      ['orders', 'data', 'rows', 'result'],
      includeAllStatus
    );

    const orders = (rows || []).map((order: any) => this.transformApiOrder(order));
    console.log('✅ [Orders API Response] Received', orders.length, 'orders');
    return orders;
  }

  async getSalesSummaryDetails(
    storeId: string,
    from: string | Date,
    to: string | Date,
    pageNumber = 1,
    pageSize = 50
  ): Promise<SalesSummaryDetailsPage> {
    const endpoint = environment.api?.salesSummaryDetailsApi;
    await this.authService.waitForAuth();
    const token = await this.authService.getFirebaseIdToken(true);
    if (!token) throw new Error('Sign in before loading sales details');
    if (!endpoint) throw new Error('Sales summary details API is not configured');
    if (!storeId || storeId === 'all') throw new Error('A specific store is required');

    const params = new URLSearchParams({
      storeId,
      from: from instanceof Date ? formatUtcDateForApi(from) : from.replace(/-/g, ''),
      to: to instanceof Date ? formatUtcDateForApi(to) : to.replace(/-/g, ''),
      page_number: String(pageNumber),
      page_size: String(Math.min(pageSize, 100))
    });
    const response = await fetch(`${endpoint}?${params.toString()}`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    if (!response.ok) {
      throw new Error(`Sales summary details request failed: ${response.status}`);
    }

    const payload = await response.json();
    const rows = this.findNestedArray(payload, ['orders', 'sales', 'details', 'records', 'rows', 'data', 'result']);
    if (!rows) {
      throw new Error('Sales summary details response did not contain an orders array.');
    }

    return {
      orders: rows.map((order: any) => this.transformApiOrder(order)),
      count: Number(payload?.count ?? rows.length),
      pageSize: Number(payload?.page_size ?? Math.min(pageSize, 100)),
      pageNumber: Number(payload?.page_number ?? pageNumber),
      hasMore: Boolean(payload?.has_more)
    };
  }

  async getSalesSummaryOrderDetails(identifier: { orderId: string } | { invoiceNumber: string }): Promise<Order['items']> {
    const endpoint = environment.api?.salesSummaryOrderDetailsApi;
    await this.authService.waitForAuth();
    const token = await this.authService.getFirebaseIdToken(true);
    if (!token) throw new Error('Sign in before loading order details');
    if (!endpoint) throw new Error('Sales summary order details API is not configured');

    const params = new URLSearchParams(
      'orderId' in identifier
        ? { orderId: identifier.orderId }
        : { invoiceNumber: identifier.invoiceNumber }
    );
    const response = await fetch(`${endpoint}?${params.toString()}`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    if (!response.ok) {
      throw new Error(`Sales summary order details request failed: ${response.status}`);
    }

    const payload = await response.json();
    const details = this.findNestedArray(payload, ['details', 'items', 'orderItems', 'order_items', 'rows', 'data', 'result']) || [];
    return details.map((row: any) => ({
      productId: row.product_id ?? row.productId ?? row.product?.id ?? '',
      itemCode: row.item_code ?? row.itemCode ?? row.sku ?? row.sku_id,
      productName: row.product_name ?? row.productName ?? row.product?.name ?? row.product ?? row.name ?? '',
      quantity: Number(row.quantity ?? row.qty ?? 0),
      price: Number(row.price ?? row.unit_price ?? row.unitPrice ?? row.selling_price ?? 0),
      total: Number(row.total ?? row.total_amount ?? row.totalAmount ?? row.line_total ?? row.subtotal ?? 0),
      vat: Number(row.vat ?? row.vat_amount ?? row.vatAmount ?? 0),
      discount: Number(row.discount ?? row.discount_amount ?? row.discountAmount ?? 0),
      isVatExempt: Boolean(row.is_vat_exempt ?? row.isVatExempt ?? row.isVatExempted)
    }));
  }

  async getSalesDashboardAdjustments(storeId: string, from: Date, to: Date, includeAllStatus = false): Promise<any[]> {
    return this.fetchBigQueryRows<any>(
      environment.api?.salesAdjustmentsApi,
      storeId,
      from,
      to,
      ['adjustments', 'data', 'rows', 'result'],
      includeAllStatus
    );
  }

  async getSalesDashboardCustomers(storeId: string, from: Date, to: Date, includeAllStatus = false): Promise<any[]> {
    return this.fetchBigQueryRows<any>(
      environment.api?.salesCustomersApi,
      storeId,
      from,
      to,
      ['customers', 'data', 'rows', 'result'],
      includeAllStatus
    );
  }

  async getSalesDashboardStatusBreakdown(storeId: string, from: Date, to: Date): Promise<any[]> {
    const summary = await this.getSalesSummaryTotals(storeId, from, to);
    return summary.statusBreakdown;
  }

  private async fetchBigQueryMetric(
    endpoint: string | undefined,
    storeId: string,
    from: Date,
    to: Date,
    keys: string[],
    includeAllStatus?: boolean
  ): Promise<number | null> {
    await this.authService.waitForAuth();
    const token = await this.authService.getFirebaseIdToken(true);

    if (!token || !endpoint || !storeId || storeId === 'all') return null;

    const getDate = (date: Date): string => {
      const year = date.getFullYear();
      const month = String(date.getMonth() + 1).padStart(2, '0');
      const day = String(date.getDate()).padStart(2, '0');
      return `${year}-${month}-${day}`;
    };

    const readMetric = (value: any): number | null => {
      if (typeof value === 'number' && Number.isFinite(value)) return value;
      if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) {
        return Number(value);
      }
      if (Array.isArray(value)) {
        const values = value.map(item => readMetric(item)).filter((item): item is number => item !== null);
        return values.length ? values.reduce((sum, item) => sum + item, 0) : null;
      }
      if (!value || typeof value !== 'object') return null;

      for (const key of keys) {
        if (value[key] !== undefined && value[key] !== null && !Number.isNaN(Number(value[key]))) {
          return Number(value[key]);
        }
      }
      for (const key of ['data', 'summary', 'result', 'rows']) {
        const nested = readMetric(value[key]);
        if (nested !== null) return nested;
      }
      return null;
    };

    const params = endpoint === environment.api?.salesSummaryApi
      ? buildSalesSummaryRequestParams(storeId, from, to)
      : buildBigQueryRequestParams(storeId, from, to, includeAllStatus);

    const response = await fetch(`${endpoint}?${params.toString()}`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    if (!response.ok) throw new Error(`BigQuery dashboard metric request failed: ${response.status}`);

    const payload = await response.json();
    const metric = Array.isArray(payload)
      ? readMetric(payload.find((row: any) => String(row?.status ?? row?.orderStatus ?? '').toLowerCase() === 'completed'))
      : readMetric(payload);
    this.logger.info('BigQuery dashboard metric API call succeeded', {
      area: 'orders',
      payload: { storeId, from: getDate(from), to: getDate(to), metric }
    });
    return metric;
  }

  private readNumericValue(value: any, keys: string[]): number | null {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) {
      return Number(value);
    }
    if (Array.isArray(value)) {
      const values = value.map(item => this.readNumericValue(item, keys)).filter((item): item is number => item !== null);
      return values.length ? values.reduce((sum, item) => sum + item, 0) : null;
    }
    if (!value || typeof value !== 'object') return null;

    for (const key of keys) {
      if (value[key] !== undefined && value[key] !== null && !Number.isNaN(Number(value[key]))) {
        return Number(value[key]);
      }
    }

    for (const nestedKey of ['data', 'summary', 'result', 'rows']) {
      const nested = this.readNumericValue(value[nestedKey], keys);
      if (nested !== null) return nested;
    }

    return null;
  }

  private async fetchBigQueryRows<T>(
    endpoint: string | undefined,
    storeId: string,
    from: Date,
    to: Date,
    keys: string[],
    includeAllStatus?: boolean
  ): Promise<T[]> {
    await this.authService.waitForAuth();
    const token = await this.authService.getFirebaseIdToken(true);

    if (!token) {
      console.warn('❌ fetchBigQueryRows - Missing token (user not authenticated or session expired)');
      return [];
    }
    if (!endpoint) {
      console.warn('❌ fetchBigQueryRows - Missing endpoint (API URL not configured)');
      return [];
    }
    if (!storeId) {
      console.warn('❌ fetchBigQueryRows - Missing storeId');
      return [];
    }
    if (storeId === 'all') {
      console.warn('❌ fetchBigQueryRows - storeId is "all" (not supported for BigQuery)');
      return [];
    }

    const params = buildBigQueryRequestParams(storeId, from, to, includeAllStatus);
    const urlString = `${endpoint}?${params.toString()}`;
    console.log('🌐 [BigQuery API Call]', urlString.split('?')[0], '| Params:', params.toString());

    const response = await fetch(urlString, {
      headers: { Authorization: `Bearer ${token}` }
    });

    if (!response.ok) {
      const errorText = await response.text();
      console.error(`❌ BigQuery dashboard rows request failed: ${response.status}`, errorText);
      throw new Error(`BigQuery dashboard rows request failed: ${response.status}`);
    }

    const payload = await response.json();
    console.log('📋 [BigQuery Response]', payload);

    const foundArray = this.findNestedArray(payload, keys);
    if (foundArray) {
      console.log('✅ [BigQuery] Found nested array in response, returning', foundArray.length, 'items');
      return foundArray as T[];
    }

    console.warn('⚠️ [BigQuery] No array found in response');
    return [];
  }

  private findNestedArray(value: any, preferredKeys: string[]): any[] | null {
    if (Array.isArray(value)) {
      return value;
    }

    if (!value || typeof value !== 'object') {
      return null;
    }

    const directKeys = [...preferredKeys, 'data', 'result', 'rows', 'orders', 'adjustments', 'customers', 'statusBreakdown', 'statuses'];

    for (const key of directKeys) {
      const nested = value[key];
      if (Array.isArray(nested)) {
        return nested;
      }

      const found = this.findNestedArray(nested, preferredKeys);
      if (found) {
        return found;
      }
    }

    for (const nestedValue of Object.values(value)) {
      const found = this.findNestedArray(nestedValue, preferredKeys);
      if (found) {
        return found;
      }
    }

    return null;
  }

  private transformApiOrder(apiOrder: any): Order {
    // Some deployments wrap the actual order under `order` or `record`, while
    // others return the row directly. Normalize both shapes before reading fields.
    apiOrder = apiOrder?.order || apiOrder?.record || apiOrder?.sale || apiOrder || {};
    const id = apiOrder.order_id || apiOrder.orderId || apiOrder.id || apiOrder.uuid || '';
    // Sales reports are grouped by order creation time; updates can occur on a
    // different reporting day and must not move the sale between date ranges.
    const dateRaw = apiOrder.created_at || apiOrder.createdAt || apiOrder.order_date || apiOrder.orderDate
      || apiOrder.datetime || apiOrder.date || apiOrder.updated_at || apiOrder.updatedAt;
    const parsedDate = dateRaw ? new Date(dateRaw) : null;
    const date = parsedDate && !Number.isNaN(parsedDate.getTime()) ? parsedDate : new Date(Number.NaN);
    const gross = Number(apiOrder.gross_amount ?? apiOrder.grossAmount ?? apiOrder.total
      ?? apiOrder.total_amount ?? apiOrder.totalAmount ?? apiOrder.amount ?? 0);
    const net = Number(apiOrder.net_amount ?? apiOrder.netAmount ?? apiOrder.total
      ?? apiOrder.total_amount ?? apiOrder.totalAmount ?? apiOrder.amount ?? gross);
    const paymentMethod = apiOrder.payment || apiOrder.payment_method || apiOrder.paymentMethod
      || apiOrder.payment_type || apiOrder.paymentType || 'cash';
    const customerInfo = apiOrder.customerInfo || apiOrder.customer_info || {};
    const customerName = customerInfo.fullName || customerInfo.name || apiOrder.soldTo
      || apiOrder.customerName || apiOrder.customer_name || apiOrder.customer || 'Walk-in Customer';
    const customerId = customerInfo.customerId
      || customerInfo.customer_id
      || apiOrder.customer_id
      || apiOrder.customerId
      || '';
    const items = Array.isArray(apiOrder.items) ? apiOrder.items : undefined;
    const itemCount = Number(
      apiOrder.total_items
      ?? apiOrder.totalItems
      ?? apiOrder.items_count
      ?? apiOrder.itemCount
      ?? apiOrder.total_quantity
      ?? apiOrder.quantity
      ?? (items ? items.reduce((sum: number, item: any) => sum + Number(item.quantity ?? item.qty ?? 0), 0) : 0)
    ) || 0;

    return {
      id,
      orderId: id || undefined,
      companyId: '',
      storeId: apiOrder.store_id || apiOrder.storeId || '',
      terminalId: apiOrder.terminalId || 'terminal-1',
      assignedCashierId: apiOrder.assignedCashierId || '',
      status: (apiOrder.status || apiOrder.order_status || apiOrder.orderStatus || apiOrder.payment_status) ?? 'completed',
      cashSale: true,
      customerId,
      soldTo: customerName,
      tin: customerInfo.tin || apiOrder.tin || '',
      businessAddress: customerInfo.address || apiOrder.businessAddress || apiOrder.customer_address || '',
      invoiceNumber: apiOrder.invoice_number || apiOrder.invoiceNumber || apiOrder.invoice_no
        || apiOrder.invoiceNo || apiOrder.transaction_number || apiOrder.transactionNumber || '',
      logoUrl: apiOrder.logoUrl || '',
      date,
      vatableSales: Number(apiOrder.vatable_sales ?? apiOrder.vatableSales ?? 0),
      vatAmount: Number(apiOrder.vat_amount ?? apiOrder.vatAmount ?? apiOrder.vat ?? 0),
      zeroRatedSales: Number(apiOrder.zero_rated_sales ?? apiOrder.zeroRatedSales ?? 0),
      vatExemptAmount: Number(apiOrder.vat_exempt_amount ?? apiOrder.vatExemptAmount ?? 0),
      discountAmount: Number(apiOrder.discount_amount ?? apiOrder.discountAmount ?? apiOrder.discount ?? 0),
      grossAmount: gross,
      netAmount: net,
      totalAmount: Number(apiOrder.total_amount ?? apiOrder.totalAmount ?? apiOrder.total ?? apiOrder.amount ?? net ?? gross),
      itemCount,
      items,
      exemptionId: apiOrder.exemptionId || '',
      signature: apiOrder.signature || '',
      atpOrOcn: apiOrder.atpOrOcn || 'OCN-2025-001234',
      birPermitNo: apiOrder.birPermitNo || 'BIR-PERMIT-2025-56789',
      inclusiveSerialNumber: apiOrder.inclusiveSerialNumber || '000001-000999',
      createdAt: date,
      message: apiOrder.message || 'Thank you for your purchase!',
      paymentMethod
    } as Order;
  }
}
