# DNS Rate Check Tool

OSINT調査用のパブリックDNSサーバーのレート制限調査ツール

## 概要

このツールは、以下のパブリックDNSサーバーのレート制限を調査します：
- **Cloudflare** (1.1.1.1)
- **Google DNS** (8.8.8.8)  
- **Quad9** (9.9.9.9)

段階的にクエリレートを増加させ、レスポンス時間とエラー率を測定してレート制限を特定します。

## 機能

- 段階的レート制限テスト (1, 5, 10, 25, 50, 100, 200, 500, 1000 QPS)
- 複数レコードタイプのサポート (A, AAAA, TXT, MX)
- リアルタイムメトリクス収集
- JSON/CSV形式での結果出力
- Cloud Run対応のコンテナ化
- レート制限の自動検出

## 使用方法

### ローカル実行

```bash
# 依存関係インストール
npm install

# TypeScriptビルド
npm run build

# 全DNSサーバーテスト実行
npm start

# 開発モード
npm run dev
```

### 特定サーバーのテスト

```bash
# 環境変数で指定
SINGLE_SERVER=Cloudflare npm start
```

### Cloud Run デプロイ

```bash
# プロジェクトIDを設定
export PROJECT_ID="your-project-id"

# デプロイ実行
./deploy.sh
```

**DNSレート制限テスト実行:**
```bash
# 全サーバーテスト
gcloud run jobs execute dns-rate-check --region=asia-northeast1

# 特定サーバーのみテスト
gcloud run jobs execute dns-rate-check --region=asia-northeast1 \
  --update-env-vars=SINGLE_SERVER=Cloudflare
```

**サブドメイン検証実行:**
```bash
# 基本検証 (SMALL: 5,000サブドメイン, 10 QPS/リゾルバー)
gcloud run jobs execute dns-rate-check --region=asia-northeast1 \
  --update-env-vars=MODE=subdomain-validation,TARGET_DOMAIN=example.com

# 中規模検証 (MEDIUM: 20,000サブドメイン, 25 QPS/リゾルバー)  
gcloud run jobs execute dns-rate-check --region=asia-northeast1 \
  --update-env-vars=MODE=subdomain-validation,TARGET_DOMAIN=example.com,SUBDOMAIN_LIST_SIZE=MEDIUM,QPS_PER_RESOLVER=25

# 大規模検証 (LARGE: 110,000サブドメイン, 50 QPS/リゾルバー)
gcloud run jobs execute dns-rate-check --region=asia-northeast1 \
  --update-env-vars=MODE=subdomain-validation,TARGET_DOMAIN=example.com,SUBDOMAIN_LIST_SIZE=LARGE,QPS_PER_RESOLVER=50
```

**結果確認:**
```bash
# Cloud Storage内の結果ファイル確認
gsutil ls gs://dns-rate-check/results/              # DNSテスト結果
gsutil ls gs://dns-rate-check/subdomain-results/    # サブドメイン検証結果

# ログ確認
gcloud logging read "resource.type=cloud_run_job AND resource.labels.job_name=dns-rate-check" \
  --limit=50 --format="table(timestamp,textPayload)"
```

## 設定

設定は `config/test-config.json` で管理されます：

```json
{
  "dnsServers": [...],
  "testDomains": [...],
  "queryTypes": ["A", "AAAA", "TXT", "MX"],
  "rateSteps": [1, 5, 10, 25, 50, 100, 200, 500, 1000],
  "testDurationSec": 30,
  "maxConcurrentQueries": 1000,
  "timeoutMs": 5000
}
```

## 環境変数

### DNSレート制限テスト
- `SINGLE_SERVER`: 特定サーバーのみテスト (Cloudflare, Google, Quad9)
- `LOG_LEVEL`: ログレベル (debug, info, warn, error)
- `CONFIG_PATH`: 設定ファイルパス
- `RESULTS_DIR`: 結果出力ディレクトリ

### サブドメイン検証
- `MODE`: `subdomain-validation` に設定でサブドメイン検証モード
- `TARGET_DOMAIN`: 対象ドメイン (必須)
- `QPS_PER_RESOLVER`: リゾルバー毎のQPS (デフォルト: 10)
- `SUBDOMAIN_LIST_SIZE`: サブドメインリストサイズ (`SMALL`: 5,000個, `MEDIUM`: 20,000個, `LARGE`: 110,000個, デフォルト: SMALL)
- `SUBDOMAIN_FILE`: カスタムサブドメインリストファイルパス (指定時はSUBDOMAIN_LIST_SIZEより優先)
- `OUTPUT_DIR`: 出力ディレクトリ (デフォルト: ./results)

### Cloud Storage
- `PROJECT_ID`: Google Cloud プロジェクトID (デフォルト: your-project-id)
- `BUCKET_NAME`: Cloud Storage バケット名 (デフォルト: dns-rate-check)

## 結果の見方

### コンソール出力例
```
【Cloudflare】
  推定レート制限: 250 QPS 付近
  - 最高テストQPS: 200 (成功率: 98.5%)
  - タイムアウト発生: 12回

【Google DNS】  
  レート制限: テスト範囲内で未検出
  - 最高テストQPS: 1000 (成功率: 99.8%)
```

### 出力ファイル
- `results/dns-rate-test-YYYY-MM-DD.json`: 詳細結果 (JSON)
- `results/dns-rate-test-YYYY-MM-DD.csv`: メトリクス (CSV)

## アーキテクチャ

```
src/
├── index.ts              # メインアプリケーション
├── dns-tester.ts         # DNS クエリ実行
├── rate-controller.ts    # レート制御
├── metrics-collector.ts  # メトリクス収集・分析
├── types.ts              # 型定義
└── config/
    └── test-config.json  # テスト設定
```

## サブドメイン検証ツール

OSINT調査用のサブドメイン検証機能も含まれています。

### 基本使用法

```bash
# example.com のサブドメインを検証 (10 QPS/リゾルバー)
npm run validate-subdomains -- --domain example.com

# 高速検証 (50 QPS/リゾルバー)
npm run validate-subdomains -- -d example.com -q 50

# カスタムサブドメインリスト使用
npm run validate-subdomains -- -d example.com -f ./my-subdomains.txt

# 結果を特定ディレクトリに保存
npm run validate-subdomains -- -d example.com -o ./my-results
```

### オプション

- `-d, --domain <domain>`: 対象ドメイン
- `-q, --qps <number>`: リゾルバー毎のQPS (デフォルト: 10)
- `-f, --file <path>`: サブドメインリストファイル
- `-o, --output <dir>`: 出力ディレクトリ
- `-h, --help`: ヘルプ表示

### 並行処理

3つのリゾルバー (Cloudflare, Google DNS, Quad9) で同時に検証を実行:

- **理論処理時間**: 約 `サブドメイン数 / (QPS × 3)` 秒
- **例**: 500サブドメイン, 10 QPS → 約17秒

### 出力ファイル

- `subdomain-validation-*.json`: 詳細結果
- `subdomain-validation-*.csv`: CSV形式データ  
- `subdomain-validation-*-found.txt`: 存在するサブドメインリスト

## 倫理的配慮

- 発見したレート制限を尊重
- 適切なテスト間隔の設定
- サービス可用性への影響を回避
- 正当なドメイン名のみ使用

## ライセンス

MIT License
