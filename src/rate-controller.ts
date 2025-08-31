import { DNSQuery, DNSResponse, DNSServer, TestConfig } from './types';
import { DNSTester } from './dns-tester';

export class RateController {
  private dnsTester: DNSTester;
  private activeQueries = new Set<Promise<DNSResponse>>();
  private querySendTimes: number[] = [];

  constructor() {
    this.dnsTester = new DNSTester();
  }

  async runRateTest(
    server: DNSServer,
    qps: number,
    config: TestConfig
  ): Promise<DNSResponse[]> {
    const results: DNSResponse[] = [];
    const testEndTime = Date.now() + (config.testDurationSec * 1000);
    const intervalMs = Math.max(1, Math.floor(1000 / qps));
    
    console.log(`Starting rate test for ${server.name} at ${qps} QPS`);
    
    let queryCount = 0;
    this.querySendTimes = [];

    const sendQuery = async (): Promise<void> => {
      if (Date.now() >= testEndTime) {
        return;
      }

      if (this.activeQueries.size >= config.maxConcurrentQueries) {
        setTimeout(sendQuery, 10);
        return;
      }

      const domain = config.testDomains[queryCount % config.testDomains.length];
      const queryType = config.queryTypes[queryCount % config.queryTypes.length];
      
      const query: DNSQuery = {
        domain,
        type: queryType,
        server: server.address,
        timestamp: Date.now()
      };

      this.querySendTimes.push(query.timestamp);
      queryCount++;

      const queryPromise = this.dnsTester.queryDNSRaw(query, config.timeoutMs);
      this.activeQueries.add(queryPromise);

      queryPromise
        .then((response) => {
          results.push(response);
          this.activeQueries.delete(queryPromise);
        })
        .catch((error) => {
          const errorResponse: DNSResponse = {
            query,
            success: false,
            responseTime: config.timeoutMs,
            error: error.message,
            responseCode: 'ERROR'
          };
          results.push(errorResponse);
          this.activeQueries.delete(queryPromise);
        });

      const nextSendTime = Date.now() + intervalMs + this.getJitter();
      if (nextSendTime < testEndTime) {
        setTimeout(sendQuery, Math.max(0, nextSendTime - Date.now()));
      }
    };

    const startTime = Date.now();
    // 単一ストリームで開始
    setTimeout(sendQuery, 0);

    while (Date.now() < testEndTime || this.activeQueries.size > 0) {
      await this.sleep(100);
      
      if (Date.now() >= testEndTime && this.activeQueries.size > 0) {
        const waitStart = Date.now();
        while (this.activeQueries.size > 0 && Date.now() - waitStart < 10000) {
          await this.sleep(100);
        }
        break;
      }
    }

    const actualDuration = (Date.now() - startTime) / 1000;
    const actualQPS = results.length / actualDuration;
    
    console.log(`Completed test for ${server.name}: ${results.length} queries in ${actualDuration.toFixed(1)}s (${actualQPS.toFixed(1)} QPS)`);
    
    return results;
  }

  getActualQPS(): number {
    if (this.querySendTimes.length < 2) return 0;
    
    const now = Date.now();
    const recentQueries = this.querySendTimes.filter(time => now - time <= 1000);
    return recentQueries.length;
  }

  getCurrentConcurrency(): number {
    return this.activeQueries.size;
  }

  private getJitter(): number {
    return Math.random() * 50 - 25;
  }

  private sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  async testBurst(
    server: DNSServer,
    burstSize: number,
    config: TestConfig
  ): Promise<DNSResponse[]> {
    console.log(`Starting burst test for ${server.name} with ${burstSize} queries`);
    
    const queries: DNSQuery[] = [];
    for (let i = 0; i < burstSize; i++) {
      const domain = config.testDomains[i % config.testDomains.length];
      const queryType = config.queryTypes[i % config.queryTypes.length];
      
      queries.push({
        domain,
        type: queryType,
        server: server.address,
        timestamp: Date.now()
      });
    }

    const promises = queries.map(query => 
      this.dnsTester.queryDNSRaw(query, config.timeoutMs)
    );

    const results = await Promise.all(promises);
    console.log(`Burst test completed: ${results.filter(r => r.success).length}/${results.length} successful`);
    
    return results;
  }
}