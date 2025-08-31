import * as fs from 'fs';
import * as path from 'path';
import { createLogger, format, transports } from 'winston';
import { Storage } from '@google-cloud/storage';
import { TestConfig, TestResult, TestMetrics } from './types';
import { RateController } from './rate-controller';
import { MetricsCollector } from './metrics-collector';
import { SubdomainValidator } from './subdomain-validator';

class DNSRateCheckApp {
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

  private rateController: RateController;
  private metricsCollector: MetricsCollector;
  private config: TestConfig;

  constructor() {
    this.rateController = new RateController();
    this.metricsCollector = new MetricsCollector();
    this.config = this.loadConfig();
  }

  private loadConfig(): TestConfig {
    const configPath = process.env.CONFIG_PATH || path.join(__dirname, '../config/test-config.json');
    
    try {
      const configData = fs.readFileSync(configPath, 'utf8');
      const config = JSON.parse(configData) as TestConfig;
      
      this.logger.info('設定ファイルを読み込みました', { 
        servers: config.dnsServers.length,
        testDomains: config.testDomains.length,
        rateSteps: config.rateSteps.length
      });
      
      return config;
    } catch (error) {
      this.logger.error('設定ファイルの読み込みに失敗しました', { 
        error: error instanceof Error ? error.message : String(error) 
      });
      throw error;
    }
  }

  async runFullTest(): Promise<TestResult> {
    const testStartTime = Date.now();
    this.logger.info('DNS レート制限テストを開始します');

    const allMetrics: TestMetrics[] = [];

    for (const server of this.config.dnsServers) {
      this.logger.info(`${server.name} (${server.address}) のテストを開始`);

      for (const qps of this.config.rateSteps) {
        try {
          this.logger.info(`${server.name}: ${qps} QPS でテスト実行中...`);
          
          const responses = await this.rateController.runRateTest(server, qps, this.config);
          const metrics = this.metricsCollector.calculateMetrics(responses, server, qps);
          
          allMetrics.push(metrics);
          
          this.logger.info(`${server.name} ${qps} QPS テスト完了`, {
            totalQueries: metrics.totalQueries,
            successRate: (100 - metrics.errorRate).toFixed(1) + '%',
            avgResponseTime: metrics.avgResponseTime + 'ms',
            rateLimited: metrics.rateLimited
          });

          // デバッグ用: 失敗したクエリの詳細を出力
          if (metrics.errorRate > 50) {
            const failedResponses = responses.filter(r => !r.success).slice(0, 5);
            this.logger.warn(`${server.name} 失敗クエリサンプル:`, {
              failures: failedResponses.map(r => ({
                domain: r.query.domain,
                type: r.query.type,
                error: r.error,
                responseCode: r.responseCode,
                responseTime: r.responseTime
              }))
            });
          }

          if (metrics.rateLimited) {
            this.logger.warn(`${server.name} でレート制限を検出。QPS を ${qps} で停止します`);
            break;
          }

          await this.sleep(2000);

        } catch (error) {
          this.logger.error(`${server.name} ${qps} QPS テストでエラー発生`, { 
            error: error instanceof Error ? error.message : String(error)
          });
        }
      }

      this.logger.info(`${server.name} のテスト完了`);
      await this.sleep(5000);
    }

    const testEndTime = Date.now();
    const summary = this.metricsCollector.generateSummary(allMetrics);

    const result: TestResult = {
      testStartTime,
      testEndTime,
      config: this.config,
      metrics: allMetrics,
      summary
    };

    await this.saveResults(result);
    this.printSummary(result);

    return result;
  }

  private async saveResults(result: TestResult): Promise<void> {
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const resultsDir = process.env.RESULTS_DIR || './results';

    if (!fs.existsSync(resultsDir)) {
      fs.mkdirSync(resultsDir, { recursive: true });
    }

    try {
      const jsonPath = path.join(resultsDir, `dns-rate-test-${timestamp}.json`);
      const jsonContent = this.metricsCollector.exportToJSON(result);
      fs.writeFileSync(jsonPath, jsonContent);
      
      const csvPath = path.join(resultsDir, `dns-rate-test-${timestamp}.csv`);
      const csvContent = this.metricsCollector.exportToCSV(result.metrics);
      fs.writeFileSync(csvPath, csvContent);

      this.logger.info('テスト結果をローカルに保存しました', {
        jsonFile: jsonPath,
        csvFile: csvPath
      });

      // Cloud Storageにアップロード
      await this.uploadToCloudStorage(jsonPath, csvPath, timestamp);
    } catch (error) {
      this.logger.error('結果の保存に失敗しました', { 
        error: error instanceof Error ? error.message : String(error) 
      });
    }
  }

  private async uploadToCloudStorage(jsonPath: string, csvPath: string, timestamp: string): Promise<void> {
    const projectId = process.env.PROJECT_ID || 'your-project-id';
    const bucketName = process.env.BUCKET_NAME || 'dns-rate-check';

    try {
      this.logger.info('Cloud Storageにアップロード中...', { bucket: bucketName });

      // Google Cloud Storage SDK を使用
      const storage = new Storage({ projectId });
      const bucket = storage.bucket(bucketName);

      // JSONファイルをアップロード
      const jsonDestination = `results/dns-rate-test-${timestamp}.json`;
      await bucket.upload(jsonPath, {
        destination: jsonDestination,
        metadata: {
          contentType: 'application/json',
          cacheControl: 'no-cache'
        }
      });

      // CSVファイルをアップロード
      const csvDestination = `results/dns-rate-test-${timestamp}.csv`;
      await bucket.upload(csvPath, {
        destination: csvDestination,
        metadata: {
          contentType: 'text/csv',
          cacheControl: 'no-cache'
        }
      });

      this.logger.info('Cloud Storageアップロード完了', {
        jsonUrl: `gs://${bucketName}/${jsonDestination}`,
        csvUrl: `gs://${bucketName}/${csvDestination}`
      });
    } catch (error) {
      this.logger.error('Cloud Storageアップロードに失敗しました', {
        error: error instanceof Error ? error.message : String(error)
      });
    }
  }

  private printSummary(result: TestResult): void {
    console.log('\n' + '='.repeat(60));
    console.log('DNS レート制限調査結果サマリー');
    console.log('='.repeat(60));
    
    const duration = ((result.testEndTime - result.testStartTime) / 1000 / 60).toFixed(1);
    console.log(`テスト実行時間: ${duration} 分`);
    console.log('');

    for (const [serverName, summary] of Object.entries(result.summary)) {
      console.log(`【${serverName}】`);
      
      if (summary.estimatedRateLimit) {
        console.log(`  推定レート制限: ${summary.estimatedRateLimit} QPS 付近`);
      } else {
        console.log(`  レート制限: テスト範囲内で未検出`);
      }
      
      for (const note of summary.notes) {
        console.log(`  - ${note}`);
      }
      console.log('');
    }

    console.log('詳細な結果は results/ ディレクトリに保存されました。');
    console.log('='.repeat(60));
  }

  private sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  async runSingleServerTest(serverName: string): Promise<TestMetrics[]> {
    const server = this.config.dnsServers.find(s => 
      s.name.toLowerCase() === serverName.toLowerCase() ||
      s.address === serverName
    );

    if (!server) {
      throw new Error(`Server not found: ${serverName}`);
    }

    this.logger.info(`${server.name} の個別テストを開始`);
    const metrics: TestMetrics[] = [];

    for (const qps of this.config.rateSteps) {
      try {
        const responses = await this.rateController.runRateTest(server, qps, this.config);
        const metric = this.metricsCollector.calculateMetrics(responses, server, qps);
        metrics.push(metric);

        if (metric.rateLimited) {
          this.logger.warn(`レート制限検出により ${qps} QPS で停止`);
          break;
        }

        await this.sleep(2000);
      } catch (error) {
        this.logger.error(`${qps} QPS テストでエラー`, { 
          error: error instanceof Error ? error.message : String(error) 
        });
      }
    }

    return metrics;
  }
}

async function main(): Promise<void> {
  try {
    const mode = process.env.MODE || 'rate-check';
    
    if (mode === 'subdomain-validation') {
      await runSubdomainValidation();
    } else {
      await runRateCheck();
    }
    
    console.log('処理完了');
    process.exit(0);
  } catch (error) {
    console.error('実行中にエラーが発生しました:', error);
    process.exit(1);
  }
}

async function runRateCheck(): Promise<void> {
  const app = new DNSRateCheckApp();
  const singleServer = process.env.SINGLE_SERVER;
  
  if (singleServer) {
    console.log(`単一サーバーテスト: ${singleServer}`);
    await app.runSingleServerTest(singleServer);
  } else {
    console.log('全サーバーテストを実行');
    await app.runFullTest();
  }
}

async function runSubdomainValidation(): Promise<void> {
  const domain = process.env.TARGET_DOMAIN;
  const qps = parseInt(process.env.QPS_PER_RESOLVER || '10', 10);
  const listSize = process.env.SUBDOMAIN_LIST_SIZE || 'SMALL';
  const subdomainFile = process.env.SUBDOMAIN_FILE; // カスタムファイルが指定されている場合
  const outputDir = process.env.OUTPUT_DIR || './results';

  if (!domain) {
    throw new Error('TARGET_DOMAIN environment variable is required for subdomain validation mode');
  }

  console.log('サブドメイン検証モード');
  console.log('='.repeat(40));
  console.log(`対象ドメイン: ${domain}`);
  console.log(`QPS/リゾルバー: ${qps}`);
  
  if (subdomainFile) {
    console.log(`カスタムサブドメインファイル: ${subdomainFile}`);
  } else {
    const sizeInfo = {
      'SMALL': '5,000個',
      'MEDIUM': '20,000個', 
      'LARGE': '110,000個'
    };
    console.log(`サブドメインリストサイズ: ${listSize.toUpperCase()} (${sizeInfo[listSize.toUpperCase() as keyof typeof sizeInfo] || '5,000個'})`);
  }
  
  console.log(`出力ディレクトリ: ${outputDir}`);
  console.log('='.repeat(40));

  const validator = new SubdomainValidator(domain, qps);

  // サブドメインリスト読み込み（ファイルパスを指定しない場合は環境変数で自動選択）
  console.log('\nサブドメインリストを読み込み中...');
  const subdomains = await validator.loadSubdomainList(subdomainFile);

  // 検証実行
  console.log('\nサブドメイン検証を開始...');
  const results = await validator.validateSubdomains(subdomains);

  // 結果保存
  console.log('\n結果を保存中...');
  await validator.saveResults(outputDir);

  // Cloud Storageにアップロード
  await uploadSubdomainResults(outputDir, domain);

  // 簡単な統計表示
  const existingCount = results.filter(r => r.exists).length;
  const uniqueExisting = new Set(results.filter(r => r.exists).map(r => r.fullDomain)).size;
  
  console.log(`\n統計:`);
  console.log(`- 総検証数: ${results.length}`);
  console.log(`- 存在確認: ${existingCount} 件`);
  console.log(`- ユニーク存在ドメイン: ${uniqueExisting} 件`);
}

async function uploadSubdomainResults(outputDir: string, domain: string): Promise<void> {
  const projectId = process.env.PROJECT_ID || 'your-project-id';
  const bucketName = process.env.BUCKET_NAME || 'dns-rate-check';

  try {
    console.log('Cloud Storageにアップロード中...');
    const storage = new Storage({ projectId });
    const bucket = storage.bucket(bucketName);

    // 最新の結果ファイルを検索
    const files = fs.readdirSync(outputDir)
      .filter(file => file.includes(`subdomain-validation-${domain}`))
      .map(file => path.join(outputDir, file));

    for (const file of files) {
      const fileName = path.basename(file);
      const destination = `subdomain-results/${fileName}`;
      
      await bucket.upload(file, {
        destination,
        metadata: {
          contentType: fileName.endsWith('.json') ? 'application/json' : 
                       fileName.endsWith('.csv') ? 'text/csv' : 'text/plain'
        }
      });

      console.log(`アップロード完了: gs://${bucketName}/${destination}`);
    }
  } catch (error) {
    console.error('Cloud Storageアップロードに失敗:', error);
  }
}

if (require.main === module) {
  main();
}

export { DNSRateCheckApp };