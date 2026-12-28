import { TestBed } from '@angular/core/testing';
import { AuthService } from './auth.service';
import { AiQueryService } from './ai-query.service';

describe('AiQueryService', () => {
  let service: AiQueryService;
  let fetchSpy: jasmine.Spy;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [
        AiQueryService,
        {
          provide: AuthService,
          useValue: {
            waitForAuth: async () => ({ uid: 'user-1' }),
            getFirebaseIdToken: async () => 'firebase-token'
          }
        }
      ]
    });
    service = TestBed.inject(AiQueryService);
    fetchSpy = spyOn(window, 'fetch');
  });

  afterEach(() => {
    TestBed.resetTestingModule();
  });

  it('sends the authenticated prompt and page and returns the tabular report', async () => {
    fetchSpy.and.resolveTo(new Response(JSON.stringify({
      success: true,
      status: 'success',
      query: 'Show top products today',
      report: {
        title: 'Top Products',
        columns: [{ key: 'product_name', label: 'Product' }],
        rows: [{ product_name: 'Coffee' }],
        total_rows: 1
      },
      pagination: {
        page: 2,
        limit: 10,
        returned_rows: 1,
        total_pages: 2,
        has_previous: true,
        has_more: false
      }
    }), { status: 200 }));

    const result = await service.ask('Show top products today', 2);
    const [url, options] = fetchSpy.calls.mostRecent().args;

    expect(url).toBe('/api/ai/query');
    expect(options?.method).toBe('POST');
    expect(options?.headers).toEqual(jasmine.objectContaining({
      Authorization: 'Bearer firebase-token'
    }));
    expect(JSON.parse(String(options?.body))).toEqual({
      message: 'Show top products today',
      page: 2,
      time_zone: Intl.DateTimeFormat().resolvedOptions().timeZone
    });
    expect(result.report?.rows).toEqual([{ product_name: 'Coffee' }]);
    expect(result.pagination?.has_previous).toBeTrue();
  });

  it('returns a clarification response for the query pane to display', async () => {
    fetchSpy.and.resolveTo(new Response(JSON.stringify({
      success: false,
      status: 'clarification_required',
      query: 'Show the best sales',
      message: 'Please specify a date range.'
    }), { status: 200 }));

    const result = await service.ask('Show the best sales');

    expect(result.status).toBe('clarification_required');
    expect(result.message).toBe('Please specify a date range.');
  });
});
