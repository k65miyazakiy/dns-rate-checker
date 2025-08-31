#!/usr/bin/env node
import * as path from 'path';
import { SubdomainValidator } from './subdomain-validator';

interface CliOptions {
  domain: string;
  qps: number;
  subdomainFile?: string;
  output?: string;
  help?: boolean;
}

function parseArguments(): CliOptions {
  const args = process.argv.slice(2);
  const options: CliOptions = {
    domain: '',
    qps: 10
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const nextArg = args[i + 1];

    switch (arg) {
      case '-d':
      case '--domain':
        if (!nextArg || nextArg.startsWith('-')) {
          throw new Error('--domain requires a value');
        }
        options.domain = nextArg;
        i++;
        break;

      case '-q':
      case '--qps':
        if (!nextArg || nextArg.startsWith('-')) {
          throw new Error('--qps requires a value');
        }
        const qpsValue = parseInt(nextArg, 10);
        if (isNaN(qpsValue) || qpsValue <= 0) {
          throw new Error('--qps must be a positive number');
        }
        options.qps = qpsValue;
        i++;
        break;

      case '-f':
      case '--file':
        if (!nextArg || nextArg.startsWith('-')) {
          throw new Error('--file requires a value');
        }
        options.subdomainFile = nextArg;
        i++;
        break;

      case '-o':
      case '--output':
        if (!nextArg || nextArg.startsWith('-')) {
          throw new Error('--output requires a value');
        }
        options.output = nextArg;
        i++;
        break;

      case '-h':
      case '--help':
        options.help = true;
        break;

      default:
        if (arg.startsWith('-')) {
          throw new Error(`Unknown option: ${arg}`);
        }
        // 位置引数として domain を設定
        if (!options.domain) {
          options.domain = arg;
        }
        break;
    }
  }

  return options;
}

function printUsage(): void {
  console.log(`
サブドメイン検証ツール

使用方法:
  npm run validate-subdomains -- [オプション] <domain>
  
または:
  node dist/subdomain-cli.js [オプション] <domain>

引数:
  domain                     対象ドメイン (例: example.com)

オプション:
  -d, --domain <domain>      対象ドメイン
  -q, --qps <number>         リゾルバー毎のQPS (デフォルト: 10)
  -f, --file <path>          サブドメインリストファイル
                            (デフォルト: src/resources/subdomains-top1million-5000.txt)
  -o, --output <directory>   出力ディレクトリ (デフォルト: ./results)
  -h, --help                 このヘルプを表示

例:
  # example.com のサブドメインを 20 QPS で検証
  npm run validate-subdomains -- --domain example.com --qps 20
  
  # カスタムサブドメインリストを使用
  npm run validate-subdomains -- -d example.com -f ./my-subdomains.txt
  
  # 結果を特定のディレクトリに保存
  npm run validate-subdomains -- -d example.com -o ./my-results

注意:
  - 3つのリゾルバー (Cloudflare, Google DNS, Quad9) で並行処理
  - 理論処理時間: 約 5000 / (QPS × 3) 秒
  - 例: 10 QPS → 約 167秒 (約2.8分)
`);
}

async function main(): Promise<void> {
  try {
    const options = parseArguments();

    if (options.help) {
      printUsage();
      process.exit(0);
    }

    if (!options.domain) {
      console.error('エラー: ドメインが指定されていません');
      printUsage();
      process.exit(1);
    }

    // デフォルトのサブドメインファイル
    const defaultSubdomainFile = path.join(__dirname, '../src/resources/subdomains-top1million-5000.txt');
    const subdomainFile = options.subdomainFile || defaultSubdomainFile;
    const outputDir = options.output || './results';

    console.log('サブドメイン検証ツール');
    console.log('='.repeat(40));
    console.log(`対象ドメイン: ${options.domain}`);
    console.log(`QPS/リゾルバー: ${options.qps}`);
    console.log(`サブドメインファイル: ${subdomainFile}`);
    console.log(`出力ディレクトリ: ${outputDir}`);
    console.log(`理論処理時間: 約 ${Math.ceil(5000 / (options.qps * 3))} 秒`);
    console.log('='.repeat(40));

    const validator = new SubdomainValidator(options.domain, options.qps);

    // サブドメインリスト読み込み
    console.log('\nサブドメインリストを読み込み中...');
    const subdomains = await validator.loadSubdomainList(subdomainFile);

    // 検証実行
    console.log('\nサブドメイン検証を開始...');
    const results = await validator.validateSubdomains(subdomains);

    // 結果保存
    console.log('\n結果を保存中...');
    await validator.saveResults(outputDir);

    console.log('\n検証完了！');
    
    // 簡単な統計表示
    const existingCount = results.filter(r => r.exists).length;
    const uniqueExisting = new Set(results.filter(r => r.exists).map(r => r.fullDomain)).size;
    
    console.log(`\n統計:`);
    console.log(`- 総検証数: ${results.length}`);
    console.log(`- 存在確認: ${existingCount} 件`);
    console.log(`- ユニーク存在ドメイン: ${uniqueExisting} 件`);

    process.exit(0);
  } catch (error) {
    console.error('エラー:', error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}

if (require.main === module) {
  main();
}

export { main };