import * as fs from 'fs';
import * as path from 'path';
import { createLogger, format, transports } from 'winston';
import { DNSTester } from './dns-tester';
import { DNSQuery, DNSServer } from './types';

interface ValidationResult {
  subdomain: string;
  fullDomain: string;
  resolver: string;
  exists: boolean;
  responseTime: number;
  error?: string;
  timestamp: number;
}

interface ValidationStats {
  total: number;
  validated: number;
  existing: number;
  nonExisting: number;
  errors: number;
  startTime: number;
  endTime?: number;
  avgResponseTime: number;
}

interface ResolverTiming {
  resolver: string;
  startTime: number;
  endTime?: number;
  queryCount: number;
}

interface ResolverWorkQueue {
  resolver: string;
  queue: string[];
  completed: boolean;
  processing: boolean;
}

interface StealResult {
  subdomain: string;
  fromResolver: string;
  stolenCount: number;
  remainingInSource: number;
  addedToOwnQueue: number;
}

export class SubdomainValidator {
  private logger = createLogger({
    level: process.env.LOG_LEVEL || 'info',
    format: format.combine(
      format.timestamp(),
      format.errors({ stack: true }),
      format.json()
    ),
    transports: [
      new transports.Console({
        format: format.combine(
          format.colorize(),
          format.simple()
        )
      })
    ]
  });

  private dnsTester = new DNSTester();
  private results: ValidationResult[] = [];
  private stats: ValidationStats;
  private resolverTimings: ResolverTiming[] = [];
  private workQueues: Map<string, ResolverWorkQueue> = new Map();
  private stealingStats: Map<string, { stolen: number, stealingEvents: number }> = new Map();

  constructor(private targetDomain: string, private qpsPerResolver: number) {
    this.stats = {
      total: 0,
      validated: 0,
      existing: 0,
      nonExisting: 0,
      errors: 0,
      startTime: Date.now(),
      avgResponseTime: 0
    };
  }

  async loadSubdomainList(filePath?: string): Promise<string[]> {
    // 環境変数からサイズを選択、デフォルトはSMALL
    const listSize = process.env.SUBDOMAIN_LIST_SIZE || 'SMALL';
    
    // ファイルパスが指定されていない場合は環境変数に基づいてデフォルトファイルを選択
    if (!filePath) {
      const resourceDir = path.join(__dirname, 'resources');
      switch (listSize.toUpperCase()) {
        case 'SMALL':
          filePath = path.join(resourceDir, 'subdomains-top1million-5000.txt');
          break;
        case 'MEDIUM':
          filePath = path.join(resourceDir, 'subdomains-top1million-20000.txt');
          break;
        case 'LARGE':
          filePath = path.join(resourceDir, 'subdomains-top1million-110000.txt');
          break;
        default:
          filePath = path.join(resourceDir, 'subdomains-top1million-5000.txt');
          this.logger.warn(`無効なSUBDOMAIN_LIST_SIZE: ${listSize}. SMALLを使用します`);
          break;
      }
    }

    try {
      const content = fs.readFileSync(filePath, 'utf-8');
      const subdomains = content
        .split('\n')
        .map(line => line.trim())
        .filter(line => line.length > 0 && !line.startsWith('#'));
      
      this.logger.info(`サブドメインリストを読み込みました: ${subdomains.length}個`, { 
        file: filePath,
        listSize: listSize.toUpperCase()
      });
      return subdomains;
    } catch (error) {
      this.logger.error('サブドメインリストの読み込みに失敗', { 
        error: error instanceof Error ? error.message : String(error) 
      });
      throw error;
    }
  }

  async validateSubdomains(subdomains: string[]): Promise<ValidationResult[]> {
    const resolvers: DNSServer[] = [
      { name: 'Cloudflare', address: '1.1.1.1', description: 'Cloudflare DNS' },
      { name: 'Google', address: '8.8.8.8', description: 'Google DNS' },
      { name: 'Quad9', address: '9.9.9.9', description: 'Quad9 DNS' }
    ];

    // サブドメインリストを各リゾルバーに分散
    const subdomainChunks = this.distributeSubdomains(subdomains, resolvers.length);

    this.stats.total = subdomains.length;
    this.logger.info('サブドメイン検証を開始', {
      targetDomain: this.targetDomain,
      subdomains: subdomains.length,
      resolvers: resolvers.length,
      distribution: subdomainChunks.map(chunk => chunk.length),
      qpsPerResolver: this.qpsPerResolver,
      estimatedTime: Math.ceil(Math.max(...subdomainChunks.map(chunk => chunk.length)) / this.qpsPerResolver) + '秒'
    });

    // 各リゾルバーのタイミング記録とワークキューを初期化
    this.resolverTimings = resolvers.map((resolver, index) => ({
      resolver: resolver.name,
      startTime: Date.now(),
      queryCount: subdomainChunks[index].length
    }));

    // ワークキューと盗み統計を初期化
    resolvers.forEach((resolver, index) => {
      this.workQueues.set(resolver.name, {
        resolver: resolver.name,
        queue: [...subdomainChunks[index]], // コピーを作成
        completed: false,
        processing: false
      });
      this.stealingStats.set(resolver.name, { stolen: 0, stealingEvents: 0 });
    });

    // 各リゾルバーに異なるサブドメイン群を割り当てて並行処理
    const resolverPromises = resolvers.map((resolver, index) =>
      this.processWithResolverWorkStealing(resolver)
    );

    await Promise.all(resolverPromises);

    this.stats.endTime = Date.now();
    this.calculateFinalStats();
    this.printSummary();

    return this.results;
  }

  private async processWithResolver(resolver: DNSServer, subdomains: string[]): Promise<void> {
    this.logger.info(`${resolver.name} での検証開始`, { qps: this.qpsPerResolver });

    const intervalMs = Math.max(10, Math.floor(1000 / this.qpsPerResolver));
    let index = 0;

    const processNext = async (): Promise<void> => {
      if (index >= subdomains.length) return;

      const subdomain = subdomains[index++];
      const fullDomain = `${subdomain}.${this.targetDomain}`;

      const query: DNSQuery = {
        domain: fullDomain,
        type: 'A',
        server: resolver.address,
        timestamp: Date.now()
      };

      try {
        const response = await this.dnsTester.queryDNSRaw(query, 5000);
        
        // レスポンスエラーがある場合はログ出力
        if (response.error) {
          this.logger.warn(`DNS応答エラー`, {
            subdomain,
            fullDomain,
            resolver: resolver.name,
            error: response.error,
            errorType: this.categorizeError(response.error),
            responseTime: response.responseTime
          });
        }
        
        const result: ValidationResult = {
          subdomain,
          fullDomain,
          resolver: resolver.name,
          exists: response.success,
          responseTime: response.responseTime,
          error: response.error,
          timestamp: Date.now()
        };

        this.results.push(result);
        this.updateStats(result);

        // 進捗表示
        if (this.stats.validated % 100 === 0) {
          this.printProgress();
        }

      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        
        const result: ValidationResult = {
          subdomain,
          fullDomain,
          resolver: resolver.name,
          exists: false,
          responseTime: 5000,
          error: errorMessage,
          timestamp: Date.now()
        };

        // エラー発生時のリアルタイムログ
        this.logger.warn(`DNS解決例外エラー`, {
          subdomain,
          fullDomain,
          resolver: resolver.name,
          error: errorMessage,
          errorType: this.categorizeError(errorMessage)
        });

        this.results.push(result);
        this.updateStats(result);
      }

      // 次のクエリをスケジュール
      if (index < subdomains.length) {
        setTimeout(processNext, intervalMs);
      }
    };

    // 初期クエリを開始
    processNext();

    // 全完了まで待機
    while (this.results.filter(r => r.resolver === resolver.name).length < subdomains.length) {
      await this.sleep(100);
    }

    // このリゾルバーの終了時間を記録
    const timing = this.resolverTimings.find(t => t.resolver === resolver.name);
    if (timing) {
      timing.endTime = Date.now();
    }

    this.logger.info(`${resolver.name} での検証完了`);
  }

  private async processWithResolverWorkStealing(resolver: DNSServer): Promise<void> {
    const workQueue = this.workQueues.get(resolver.name);
    if (!workQueue) return;

    workQueue.processing = true;
    this.logger.info(`${resolver.name} での検証開始 (Work Stealing)`, { 
      initialQueue: workQueue.queue.length,
      qps: this.qpsPerResolver 
    });

    const intervalMs = Math.max(10, Math.floor(1000 / this.qpsPerResolver));

    const processNext = async (): Promise<void> => {
      // 自分のキューから取得を試行
      let subdomain = workQueue.queue.shift();
      
      // 自分のキューが空の場合、他のリゾルバーから仕事を盗む
      if (!subdomain) {
        const stealResult = this.stealWork(resolver.name);
        if (stealResult) {
          subdomain = stealResult.subdomain;
          
          // 統計情報を更新
          const stats = this.stealingStats.get(resolver.name);
          if (stats) {
            stats.stolen += stealResult.stolenCount;
            stats.stealingEvents++;
          }
          
          this.logger.info(`${resolver.name} が ${stealResult.fromResolver} から仕事を取得`, {
            subdomain: subdomain,
            stolenCount: stealResult.stolenCount,
            remainingInSource: stealResult.remainingInSource,
            addedToOwnQueue: stealResult.addedToOwnQueue
          });
        }
      }

      if (!subdomain) {
        // もう処理するものがない
        workQueue.completed = true;
        return;
      }

      const fullDomain = `${subdomain}.${this.targetDomain}`;

      const query: DNSQuery = {
        domain: fullDomain,
        type: 'A',
        server: resolver.address,
        timestamp: Date.now()
      };

      try {
        const response = await this.dnsTester.queryDNSRaw(query, 5000);
        
        // レスポンスエラーがある場合はログ出力
        if (response.error) {
          this.logger.warn(`DNS応答エラー (Work Stealing)`, {
            subdomain,
            fullDomain,
            resolver: resolver.name,
            error: response.error,
            errorType: this.categorizeError(response.error),
            responseTime: response.responseTime
          });
        }
        
        const result: ValidationResult = {
          subdomain,
          fullDomain,
          resolver: resolver.name,
          exists: response.success,
          responseTime: response.responseTime,
          error: response.error,
          timestamp: Date.now()
        };

        this.results.push(result);
        this.updateStats(result);

        // 進捗表示
        if (this.stats.validated % 100 === 0) {
          this.printProgress();
        }

      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        
        const result: ValidationResult = {
          subdomain,
          fullDomain,
          resolver: resolver.name,
          exists: false,
          responseTime: 5000,
          error: errorMessage,
          timestamp: Date.now()
        };

        // エラー発生時のリアルタイムログ
        this.logger.warn(`DNS解決例外エラー (Work Stealing)`, {
          subdomain,
          fullDomain,
          resolver: resolver.name,
          error: errorMessage,
          errorType: this.categorizeError(errorMessage)
        });

        this.results.push(result);
        this.updateStats(result);
      }

      // 次のクエリをスケジュール
      setTimeout(() => processNext(), intervalMs);
    };

    // 初期クエリを開始
    await processNext();

    // 完了まで待機
    while (!workQueue.completed) {
      await this.sleep(100);
    }

    // このリゾルバーの終了時間を記録
    const timing = this.resolverTimings.find(t => t.resolver === resolver.name);
    if (timing) {
      timing.endTime = Date.now();
      // 実際に処理したクエリ数で更新
      timing.queryCount = this.results.filter(r => r.resolver === resolver.name).length;
    }

    this.logger.info(`${resolver.name} での検証完了 (Work Stealing)`);
  }

  private stealWork(currentResolver: string): StealResult | undefined {
    // 他のリゾルバーで最も多くの未処理タスクがあるものを探す
    let maxQueue: ResolverWorkQueue | undefined;
    let maxQueueSize = 0;

    for (const [resolverName, queue] of this.workQueues) {
      if (resolverName !== currentResolver && 
          !queue.completed && 
          queue.queue.length > maxQueueSize) {
        maxQueue = queue;
        maxQueueSize = queue.queue.length;
      }
    }

    // 最大キューの半分を盗む（最低1個、最大50個）
    if (maxQueue && maxQueueSize > 1) {
      const stealCount = Math.min(50, Math.max(1, Math.floor(maxQueueSize / 2)));
      const beforeSteal = maxQueue.queue.length;
      const stolen = maxQueue.queue.splice(0, stealCount);
      const afterSteal = maxQueue.queue.length;
      
      let addedToOwnQueue = 0;
      if (stolen.length > 1) {
        // 複数盗んだ場合は、残りを自分のキューに追加
        const currentQueue = this.workQueues.get(currentResolver);
        if (currentQueue) {
          const toAdd = stolen.slice(1);
          currentQueue.queue.unshift(...toAdd);
          addedToOwnQueue = toAdd.length;
        }
      }
      
      // 詳細ログ用の情報を記録
      this.logger.debug(`Work Stealing詳細`, {
        stealer: currentResolver,
        victim: maxQueue.resolver,
        beforeSteal,
        afterSteal,
        totalStolen: stolen.length,
        immediateProcess: 1,
        queuedForLater: addedToOwnQueue
      });

      return {
        subdomain: stolen[0],
        fromResolver: maxQueue.resolver,
        stolenCount: stolen.length,
        remainingInSource: afterSteal,
        addedToOwnQueue
      };
    }

    return undefined;
  }

  private updateStats(result: ValidationResult): void {
    this.stats.validated++;
    
    if (result.error) {
      this.stats.errors++;
    } else if (result.exists) {
      this.stats.existing++;
    } else {
      this.stats.nonExisting++;
    }

    // 平均レスポンス時間更新
    const totalResponseTime = this.results.reduce((sum, r) => sum + r.responseTime, 0);
    this.stats.avgResponseTime = totalResponseTime / this.results.length;
  }

  private calculateFinalStats(): void {
    const duration = (this.stats.endTime! - this.stats.startTime) / 1000;
    const actualQps = this.stats.validated / duration;
    
    // リゾルバーごとの統計計算
    const resolverStats = this.calculateResolverStats();
    
    this.logger.info('検証完了', {
      duration: `${duration.toFixed(1)}秒`,
      totalActualQps: `${actualQps.toFixed(1)} QPS`,
      avgResponseTime: `${this.stats.avgResponseTime.toFixed(1)}ms`,
      resolverStats
    });
  }

  private printProgress(): void {
    const progress = (this.stats.validated / this.stats.total * 100).toFixed(1);
    const elapsed = (Date.now() - this.stats.startTime) / 1000;
    const estimatedTotal = elapsed / (this.stats.validated / this.stats.total);
    const remaining = Math.max(0, estimatedTotal - elapsed);

    console.log(`進捗: ${progress}% (${this.stats.validated}/${this.stats.total}) - 残り約${remaining.toFixed(0)}秒`);
  }

  private printSummary(): void {
    const duration = ((this.stats.endTime! - this.stats.startTime) / 1000).toFixed(1);
    const existingDomains = this.results.filter(r => r.exists);
    const resolverStats = this.calculateResolverStats();
    
    console.log('\n' + '='.repeat(60));
    console.log('サブドメイン検証結果サマリー');
    console.log('='.repeat(60));
    console.log(`対象ドメイン: ${this.targetDomain}`);
    console.log(`処理時間: ${duration}秒`);
    console.log(`総検証数: ${this.stats.validated}`);
    console.log(`存在するサブドメイン: ${this.stats.existing}`);
    console.log(`存在しないサブドメイン: ${this.stats.nonExisting}`);
    console.log(`エラー: ${this.stats.errors}`);
    console.log(`平均レスポンス時間: ${this.stats.avgResponseTime.toFixed(1)}ms`);
    
    // 合算QPS計算と表示
    const totalActualQps = Object.values(resolverStats).reduce((sum, stats) => sum + stats.actualQps, 0);
    console.log(`合算QPS: ${totalActualQps.toFixed(1)} QPS`);
    
    // リゾルバーごとの実績QPS表示（個別の処理時間を使用）
    console.log('\nリゾルバー別実績:');
    Object.entries(resolverStats).forEach(([resolver, stats]) => {
      const stealStats = this.stealingStats.get(resolver);
      const stealInfo = stealStats ? ` (盗み: ${stealStats.stolen}個/${stealStats.stealingEvents}回)` : '';
      console.log(`  ${resolver}: ${stats.count}クエリ, ${stats.duration.toFixed(1)}秒, ${stats.actualQps.toFixed(1)} QPS${stealInfo}`);
    });

    // Work Stealing統計サマリー
    const totalStealing = Array.from(this.stealingStats.values()).reduce(
      (sum, stats) => ({ stolen: sum.stolen + stats.stolen, events: sum.events + stats.stealingEvents }),
      { stolen: 0, events: 0 }
    );
    
    if (totalStealing.events > 0) {
      console.log(`\nWork Stealing統計: ${totalStealing.stolen}個のタスクが${totalStealing.events}回の盗み操作で再配分されました`);
    }

    // エラー詳細統計
    if (this.stats.errors > 0) {
      const errorStats: { [errorType: string]: number } = {};
      this.results.filter(r => r.error).forEach(r => {
        const errorType = this.categorizeError(r.error!);
        errorStats[errorType] = (errorStats[errorType] || 0) + 1;
      });

      console.log('\nエラー詳細統計:');
      Object.entries(errorStats).forEach(([errorType, count]) => {
        console.log(`  ${errorType}: ${count}回`);
      });
    }
    
    if (existingDomains.length > 0) {
      console.log('\n発見されたサブドメイン:');
      const uniqueDomains = [...new Set(existingDomains.map(r => r.fullDomain))];
      uniqueDomains.slice(0, 20).forEach(domain => {
        console.log(`  - ${domain}`);
      });
      
      if (uniqueDomains.length > 20) {
        console.log(`  ... 他 ${uniqueDomains.length - 20} 個`);
      }
    }
    
    console.log('='.repeat(60));
  }

  async saveResults(outputDir: string = './results'): Promise<void> {
    if (!fs.existsSync(outputDir)) {
      fs.mkdirSync(outputDir, { recursive: true });
    }

    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const basename = `subdomain-validation-${this.targetDomain}-${timestamp}`;

    // JSON結果保存
    const jsonPath = path.join(outputDir, `${basename}.json`);
    const jsonData = {
      targetDomain: this.targetDomain,
      qpsPerResolver: this.qpsPerResolver,
      stats: this.stats,
      results: this.results
    };
    fs.writeFileSync(jsonPath, JSON.stringify(jsonData, null, 2));

    // CSV結果保存
    const csvPath = path.join(outputDir, `${basename}.csv`);
    const csvHeaders = 'Subdomain,Full Domain,Resolver,Exists,Response Time (ms),Error,Timestamp\n';
    const csvRows = this.results.map(r => 
      `${r.subdomain},${r.fullDomain},${r.resolver},${r.exists},${r.responseTime},${r.error || ''},${new Date(r.timestamp).toISOString()}`
    ).join('\n');
    fs.writeFileSync(csvPath, csvHeaders + csvRows);

    // 存在するサブドメインのみのリスト
    const existingDomains = [...new Set(this.results.filter(r => r.exists).map(r => r.fullDomain))];
    const existingPath = path.join(outputDir, `${basename}-found.txt`);
    fs.writeFileSync(existingPath, existingDomains.join('\n'));

    this.logger.info('結果ファイルを保存しました', {
      json: jsonPath,
      csv: csvPath,
      found: existingPath
    });
  }

  private calculateResolverStats(): { [resolver: string]: { count: number, actualQps: number, duration: number } } {
    const stats: { [resolver: string]: { count: number, actualQps: number, duration: number } } = {};
    
    // 各リゾルバーの個別処理時間でQPSを計算
    this.resolverTimings.forEach(timing => {
      if (timing.endTime) {
        const duration = (timing.endTime - timing.startTime) / 1000; // 秒
        stats[timing.resolver] = {
          count: timing.queryCount,
          actualQps: timing.queryCount / duration,
          duration: duration
        };
      }
    });
    
    return stats;
  }

  private categorizeError(error: string): string {
    if (error.includes('TIMEOUT') || error.includes('timeout')) return 'TIMEOUT';
    if (error.includes('NXDOMAIN')) return 'NXDOMAIN';
    if (error.includes('SERVFAIL')) return 'SERVFAIL';
    if (error.includes('REFUSED')) return 'REFUSED';
    if (error.includes('ENOTFOUND')) return 'ENOTFOUND';
    if (error.includes('ECONNREFUSED')) return 'ECONNREFUSED';
    if (error.includes('ETIMEDOUT')) return 'ETIMEDOUT';
    return 'UNKNOWN';
  }

  private distributeSubdomains(subdomains: string[], numChunks: number): string[][] {
    const chunks: string[][] = Array.from({ length: numChunks }, () => []);
    
    // サブドメインを各リゾルバーに順番に配分
    subdomains.forEach((subdomain, index) => {
      chunks[index % numChunks].push(subdomain);
    });
    
    return chunks;
  }

  private sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
  }
}