import { CommonModule } from '@angular/common';
import { Component, inject } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { AiQueryResponse, AiQueryService } from '../../../services/ai-query.service';

@Component({
  selector: 'app-ai-query',
  standalone: true,
  imports: [CommonModule, FormsModule],
  templateUrl: './ai-query.component.html',
  styleUrl: './ai-query.component.scss'
})
export class AiQueryComponent {
  private readonly aiQueryService = inject(AiQueryService);

  question = '';
  submittedQuestion = '';
  response: AiQueryResponse | null = null;
  errorMessage: string | null = null;
  loading = false;

  readonly examples = [
    'Show the top 10 products by completed quantity today',
    'Which products sold the most this month?',
    'Show completed invoice counts by cashier yesterday'
  ];

  get canGoPrevious(): boolean {
    return !this.loading && this.response?.pagination?.has_previous === true;
  }

  get canGoNext(): boolean {
    return !this.loading && this.response?.pagination?.has_more === true;
  }

  async submitQuery(): Promise<void> {
    const message = this.question.trim();
    if (!message) {
      this.errorMessage = 'Enter a question to run an AI report.';
      this.response = null;
      return;
    }

    this.submittedQuestion = message;
    await this.loadPage(1);
  }

  async runExample(example: string): Promise<void> {
    this.question = example;
    await this.submitQuery();
  }

  async previousPage(): Promise<void> {
    const page = this.response?.pagination?.page;
    if (this.canGoPrevious && page) {
      await this.loadPage(page - 1);
    }
  }

  async nextPage(): Promise<void> {
    const page = this.response?.pagination?.page;
    if (this.canGoNext && page) {
      await this.loadPage(page + 1);
    }
  }

  formatValue(value: unknown): string {
    if (value === null || value === undefined || value === '') return '—';
    if (typeof value === 'object') return JSON.stringify(value);
    return String(value);
  }

  formatFilter(filter: Record<string, unknown>): string {
    const field = String(filter['label'] ?? filter['field'] ?? filter['key'] ?? 'Filter');
    const operator = typeof filter['operator'] === 'string' ? ` ${filter['operator']}` : '';
    const value = filter['value'];
    if (value === undefined) return `${field}${operator}`;
    const formattedValue = Array.isArray(value) ? value.join(', ') : this.formatValue(value);
    return `${field}${operator}: ${formattedValue}`;
  }

  private async loadPage(page: number): Promise<void> {
    this.loading = true;
    this.errorMessage = null;
    this.response = null;
    try {
      this.response = await this.aiQueryService.ask(this.submittedQuestion, page);
    } catch (error) {
      console.error('AI query request failed.', error);
      this.errorMessage = error instanceof Error
        ? error.message
        : 'Could not run the AI report. Please try again.';
    } finally {
      this.loading = false;
    }
  }
}
