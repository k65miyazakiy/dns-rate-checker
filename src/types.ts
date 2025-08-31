export interface DNSServer {
  name: string;
  address: string;
  description: string;
}

export interface TestConfig {
  dnsServers: DNSServer[];
  testDomains: string[];
  queryTypes: string[];
  rateSteps: number[];
  testDurationSec: number;
  maxConcurrentQueries: number;
  timeoutMs: number;
}

export interface DNSQuery {
  domain: string;
  type: string;
  server: string;
  timestamp: number;
}

export interface DNSResponse {
  query: DNSQuery;
  success: boolean;
  responseTime: number;
  responseCode?: string;
  error?: string;
  rcode?: number;
}

export interface TestMetrics {
  server: string;
  qps: number;
  totalQueries: number;
  successfulQueries: number;
  failedQueries: number;
  timeouts: number;
  avgResponseTime: number;
  minResponseTime: number;
  maxResponseTime: number;
  errorRate: number;
  rateLimited: boolean;
  rateLimitDetectedAt?: number;
}

export interface TestResult {
  testStartTime: number;
  testEndTime: number;
  config: TestConfig;
  metrics: TestMetrics[];
  summary: {
    [serverName: string]: {
      estimatedRateLimit: number | null;
      notes: string[];
    };
  };
}