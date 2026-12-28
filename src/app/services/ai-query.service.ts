import { Injectable, inject } from '@angular/core';
import { AuthService } from './auth.service';
import { environment } from '../../environments/environment';

export interface AiQueryColumn {
  key: string;
  label: string;
  data_type?: string;
  kind?: string;
}

export interface AiQueryReport {
  title: string;
  columns: AiQueryColumn[];
  rows: Array<Record<string, unknown>>;
  total_rows: number;
}

export interface AiQueryPagination {
  page: number;
  limit: number;
  returned_rows: number;
  total_pages: number;
  has_previous: boolean;
  has_more: boolean;
}

export interface AiQueryResponse {
  success: boolean;
  status: 'success' | 'clarification_required';
  query: string;
  report?: AiQueryReport;
  visualization?: { type: string };
  applied_filters?: Array<Record<string, unknown>>;
  date_range?: Record<string, string>;
  pagination?: AiQueryPagination;
  message?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseAiQueryResponse(payload: unknown): AiQueryResponse {
  if (
    !isRecord(payload) ||
    typeof payload['success'] !== 'boolean' ||
    typeof payload['status'] !== 'string' ||
    typeof payload['query'] !== 'string'
  ) {
    throw new Error('The AI query API returned an invalid response.');
  }

  const success = payload['success'];
  const status = payload['status'];
  const query = payload['query'];
  const message = payload['message'];

  if (status === 'clarification_required' && success === false) {
    if (typeof message !== 'string' || !message.trim()) {
      throw new Error('The AI query API requested clarification without a message.');
    }
    return {
      success: false,
      status: 'clarification_required',
      query,
      message
    };
  }

  const rawReport = payload['report'];
  if (status !== 'success' || success !== true || !isRecord(rawReport)) {
    throw new Error(typeof message === 'string' && message
      ? message
      : 'The AI query could not produce a report.');
  }

  const reportTitle = rawReport['title'];
  const rawColumns = rawReport['columns'];
  const rawRows = rawReport['rows'];
  const totalRows = rawReport['total_rows'];
  if (
    typeof reportTitle !== 'string' ||
    !Array.isArray(rawColumns) ||
    !rawColumns.every(column =>
      isRecord(column) &&
      typeof column['key'] === 'string' &&
      typeof column['label'] === 'string'
    ) ||
    !Array.isArray(rawRows) ||
    !rawRows.every(isRecord) ||
    typeof totalRows !== 'number' ||
    !Number.isFinite(totalRows)
  ) {
    throw new Error('The AI query API returned an invalid report table.');
  }

  let pagination: AiQueryPagination | undefined;
  const rawPagination = payload['pagination'];
  if (rawPagination !== undefined) {
    if (
      !isRecord(rawPagination) ||
      typeof rawPagination['page'] !== 'number' ||
      typeof rawPagination['limit'] !== 'number' ||
      typeof rawPagination['returned_rows'] !== 'number' ||
      typeof rawPagination['total_pages'] !== 'number' ||
      typeof rawPagination['has_previous'] !== 'boolean' ||
      typeof rawPagination['has_more'] !== 'boolean'
    ) {
      throw new Error('The AI query API returned invalid pagination metadata.');
    }
    pagination = {
      page: rawPagination['page'],
      limit: rawPagination['limit'],
      returned_rows: rawPagination['returned_rows'],
      total_pages: rawPagination['total_pages'],
      has_previous: rawPagination['has_previous'],
      has_more: rawPagination['has_more']
    };
  }

  const columns = rawColumns.map(column => {
    const columnRecord = column as Record<string, unknown>;
    const dataType = columnRecord['data_type'];
    const kind = columnRecord['kind'];
    return {
      key: columnRecord['key'] as string,
      label: columnRecord['label'] as string,
      ...(typeof dataType === 'string' ? { data_type: dataType } : {}),
      ...(typeof kind === 'string' ? { kind } : {})
    };
  });
  const rows = rawRows.filter(isRecord);
  const response: AiQueryResponse = {
    success: true,
    status: 'success',
    query,
    report: {
      title: reportTitle,
      columns,
      rows,
      total_rows: totalRows
    },
    ...(pagination ? { pagination } : {})
  };

  const visualization = payload['visualization'];
  if (isRecord(visualization) && typeof visualization['type'] === 'string') {
    response.visualization = { type: visualization['type'] };
  }
  const appliedFilters = payload['applied_filters'];
  if (Array.isArray(appliedFilters) && appliedFilters.every(isRecord)) {
    response.applied_filters = appliedFilters;
  }
  const dateRangePayload = payload['date_range'];
  if (isRecord(dateRangePayload)) {
    const dateRange: Record<string, string> = {};
    for (const [key, value] of Object.entries(dateRangePayload)) {
      if (typeof value === 'string') dateRange[key] = value;
    }
    response.date_range = dateRange;
  }

  return response;
}

@Injectable({ providedIn: 'root' })
export class AiQueryService {
  private readonly authService = inject(AuthService);

  async ask(message: string, page = 1): Promise<AiQueryResponse> {
    await this.authService.waitForAuth();
    const token = await this.authService.getFirebaseIdToken(true);
    if (!token) {
      throw new Error('Please sign in before running an AI report.');
    }

    const endpoint = environment.api?.aiQueryApi || '/api/ai/query';
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`
      },
      body: JSON.stringify({ message, page, time_zone: timeZone })
    });

    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      if (!response.ok) {
        throw new Error(`AI query request failed (${response.status}).`);
      }
      throw new Error('The AI query API returned invalid JSON.');
    }

    if (!response.ok) {
      const errorMessage = isRecord(payload)
        ? [payload['message'], payload['error'], payload['detail']].find(value => typeof value === 'string')
        : undefined;
      throw new Error(
        typeof errorMessage === 'string' && errorMessage
          ? errorMessage
          : `AI query request failed (${response.status}).`
      );
    }

    return parseAiQueryResponse(payload);
  }
}
