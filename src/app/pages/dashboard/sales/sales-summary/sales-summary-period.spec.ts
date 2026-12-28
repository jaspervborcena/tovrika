import { buildBigQueryRequestParams } from '../../../../services/bigquery.service';
import { resolvePeriodDateRange } from '../../../../services/report-period.utils';
import { StoreSelectionService } from '../../../../services/store-selection.service';

describe('SalesSummary period helper', () => {
  it('should default to Today and omit All Time', () => {
    const reportFilters = new StoreSelectionService();

    expect(reportFilters.selectedPeriod()).toBe('today');
    expect(reportFilters.periodOptions.map(option => option.key)).toEqual([
      'today',
      'yesterday',
      'this_week',
      'previous_week',
      'this_month',
      'previous_month',
      'date_range'
    ]);
  });

  it('should resolve today to a single local day', () => {
    const ref = new Date('2026-08-31T12:00:00');
    const { from, to } = resolvePeriodDateRange('today', ref);

    expect(from).toBe('2026-08-31');
    expect(to).toBe('2026-08-31');
  });

  it('should resolve this week from a reference date', () => {
    const ref = new Date('2026-08-31T12:00:00');
    const { from, to } = resolvePeriodDateRange('this_week', ref);

    expect(from).toBe('2026-08-31');
    expect(to).toBe('2026-09-06');
  });

  it('should honor a custom date range', () => {
    const ref = new Date('2026-08-31T12:00:00');
    const { from, to } = resolvePeriodDateRange('date_range', ref, '2026-08-20', '2026-08-27');

    expect(from).toBe('2026-08-20');
    expect(to).toBe('2026-08-27');
  });

  it('should include the includeAllStatus flag in BigQuery request params', () => {
    const params = buildBigQueryRequestParams(
      'store-1',
      new Date('2026-08-30T16:00:00.000Z'),
      new Date('2026-08-31T15:59:59.999Z'),
      true
    );

    expect(params.get('storeId')).toBe('store-1');
    expect(params.get('from')).toBe('20260830160000');
    expect(params.get('to')).toBe('20260831155959');
    expect(params.get('includeAllStatus')).toBe('true');
  });

  it('should send UTC instants for a converted local date range', () => {
    const localDayStartUtc = new Date('2026-08-30T16:00:00.000Z');
    const localDayEndUtc = new Date('2026-08-31T15:59:59.999Z');
    const params = buildBigQueryRequestParams('store-1', localDayStartUtc, localDayEndUtc);

    expect(params.get('from')).toBe('20260830160000');
    expect(params.get('to')).toBe('20260831155959');
  });

  it('should omit includeAllStatus when not provided', () => {
    const params = buildBigQueryRequestParams(
      'store-1',
      new Date('2026-08-30T16:00:00.000Z'),
      new Date('2026-08-31T15:59:59.999Z')
    );

    expect(params.has('includeAllStatus')).toBe(false);
  });
});
