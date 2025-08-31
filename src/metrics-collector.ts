import { DNSResponse, TestMetrics, DNSServer } from './types';

export class MetricsCollector {
  calculateMetrics(responses: DNSResponse[], server: DNSServer, qps: number): TestMetrics {
    const totalQueries = responses.length;
    const successfulQueries = responses.filter(r => r.success).length;
    const failedQueries = totalQueries - successfulQueries;
    const timeouts = responses.filter(r => r.error === 'TIMEOUT' || r.responseCode === 'TIMEOUT').length;
    
    const responseTimes = responses
      .filter(r => r.success && r.responseTime > 0)
      .map(r => r.responseTime);
    
    const avgResponseTime = responseTimes.length > 0 
      ? responseTimes.reduce((sum, time) => sum + time, 0) / responseTimes.length 
      : 0;
    
    const minResponseTime = responseTimes.length > 0 
      ? Math.min(...responseTimes) 
      : 0;
    
    const maxResponseTime = responseTimes.length > 0 
      ? Math.max(...responseTimes) 
      : 0;

    const errorRate = totalQueries > 0 ? failedQueries / totalQueries : 0;
    
    const rateLimited = this.detectRateLimit(responses);
    const rateLimitDetectedAt = rateLimited ? this.findRateLimitTimestamp(responses) : undefined;

    return {
      server: server.name,
      qps,
      totalQueries,
      successfulQueries,
      failedQueries,
      timeouts,
      avgResponseTime: Math.round(avgResponseTime * 100) / 100,
      minResponseTime,
      maxResponseTime,
      errorRate: Math.round(errorRate * 10000) / 100,
      rateLimited,
      rateLimitDetectedAt
    };
  }

  private detectRateLimit(responses: DNSResponse[]): boolean {
    const totalResponses = responses.length;
    if (totalResponses < 10) return false;

    const timeWindow = 5000;
    const now = Date.now();
    const recentResponses = responses.filter(r => 
      now - r.query.timestamp <= timeWindow
    );

    if (recentResponses.length < 5) return false;

    const recentFailures = recentResponses.filter(r => !r.success).length;
    const recentFailureRate = recentFailures / recentResponses.length;

    if (recentFailureRate >= 0.8) {
      return true;
    }

    const servfailCount = recentResponses.filter(r => 
      r.responseCode === 'SERVFAIL' || r.responseCode === 'REFUSED'
    ).length;
    
    if (servfailCount >= Math.min(10, recentResponses.length * 0.5)) {
      return true;
    }

    const avgResponseTime = recentResponses
      .filter(r => r.success)
      .map(r => r.responseTime)
      .reduce((sum, time, _, arr) => sum + time / arr.length, 0);
    
    if (avgResponseTime > 2000) {
      return true;
    }

    return false;
  }

  private findRateLimitTimestamp(responses: DNSResponse[]): number {
    const sortedResponses = responses
      .filter(r => !r.success)
      .sort((a, b) => a.query.timestamp - b.query.timestamp);

    if (sortedResponses.length === 0) return Date.now();

    const windowSize = 10;
    for (let i = 0; i <= sortedResponses.length - windowSize; i++) {
      const window = sortedResponses.slice(i, i + windowSize);
      const failureRate = window.length / windowSize;
      
      if (failureRate >= 0.8) {
        return window[0].query.timestamp;
      }
    }

    return sortedResponses[0].query.timestamp;
  }

  generateSummary(allMetrics: TestMetrics[]): { [serverName: string]: { estimatedRateLimit: number | null; notes: string[] } } {
    const summary: { [serverName: string]: { estimatedRateLimit: number | null; notes: string[] } } = {};

    const serverGroups = this.groupByServer(allMetrics);

    for (const [serverName, metrics] of Object.entries(serverGroups)) {
      const estimatedRateLimit = this.estimateRateLimit(metrics);
      const notes = this.generateNotes(metrics, estimatedRateLimit);

      summary[serverName] = {
        estimatedRateLimit,
        notes
      };
    }

    return summary;
  }

  private groupByServer(metrics: TestMetrics[]): { [serverName: string]: TestMetrics[] } {
    const groups: { [serverName: string]: TestMetrics[] } = {};
    
    for (const metric of metrics) {
      if (!groups[metric.server]) {
        groups[metric.server] = [];
      }
      groups[metric.server].push(metric);
    }

    return groups;
  }

  private estimateRateLimit(metrics: TestMetrics[]): number | null {
    const sortedMetrics = metrics
      .filter(m => m.totalQueries > 0)
      .sort((a, b) => a.qps - b.qps);

    for (const metric of sortedMetrics) {
      if (metric.rateLimited || metric.errorRate > 50) {
        const previousMetric = sortedMetrics.find(m => m.qps < metric.qps);
        if (previousMetric && !previousMetric.rateLimited && previousMetric.errorRate < 10) {
          return Math.floor((previousMetric.qps + metric.qps) / 2);
        }
        return metric.qps;
      }
    }

    return null;
  }

  private generateNotes(metrics: TestMetrics[], estimatedRateLimit: number | null): string[] {
    const notes: string[] = [];
    const sortedMetrics = metrics.sort((a, b) => a.qps - b.qps);

    if (estimatedRateLimit) {
      notes.push(`推定レート制限: ${estimatedRateLimit} QPS付近`);
    } else {
      notes.push('テスト範囲内でレート制限は検出されませんでした');
    }

    const highestQPS = Math.max(...sortedMetrics.map(m => m.qps));
    const highestQPSMetric = sortedMetrics.find(m => m.qps === highestQPS);
    
    if (highestQPSMetric) {
      notes.push(`最高テストQPS: ${highestQPS} (成功率: ${(100 - highestQPSMetric.errorRate).toFixed(1)}%)`);
    }

    const avgResponseTimes = sortedMetrics.map(m => m.avgResponseTime);
    const maxAvgResponseTime = Math.max(...avgResponseTimes);
    
    if (maxAvgResponseTime > 1000) {
      notes.push(`高レスポンス時間が観測されました (最大平均: ${maxAvgResponseTime.toFixed(0)}ms)`);
    }

    const timeoutCounts = sortedMetrics.map(m => m.timeouts);
    const totalTimeouts = timeoutCounts.reduce((sum, count) => sum + count, 0);
    
    if (totalTimeouts > 0) {
      notes.push(`タイムアウト発生: ${totalTimeouts}回`);
    }

    return notes;
  }

  exportToJSON(testResult: any): string {
    return JSON.stringify(testResult, null, 2);
  }

  exportToCSV(allMetrics: TestMetrics[]): string {
    const headers = [
      'Server', 'QPS', 'Total Queries', 'Successful', 'Failed', 'Timeouts',
      'Avg Response Time (ms)', 'Min Response Time (ms)', 'Max Response Time (ms)',
      'Error Rate (%)', 'Rate Limited', 'Rate Limit Detected At'
    ];

    const rows = allMetrics.map(metric => [
      metric.server,
      metric.qps,
      metric.totalQueries,
      metric.successfulQueries,
      metric.failedQueries,
      metric.timeouts,
      metric.avgResponseTime,
      metric.minResponseTime,
      metric.maxResponseTime,
      metric.errorRate,
      metric.rateLimited,
      metric.rateLimitDetectedAt ? new Date(metric.rateLimitDetectedAt).toISOString() : ''
    ]);

    return [headers.join(','), ...rows.map(row => row.join(','))].join('\n');
  }
}