#!/bin/bash

# DNS Rate Check Cloud Run デプロイスクリプト

set -e

# 設定
PROJECT_ID=${PROJECT_ID:-"your-project-id"}
REGION=${REGION:-"asia-northeast1"}
JOB_NAME=${JOB_NAME:-"dns-rate-check"}
IMAGE_NAME=${IMAGE_NAME:-"dns-rate-check"}
IMAGE_TAG=${IMAGE_TAG:-"latest"}

# 色付きログ
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m' # No Color

echo -e "${GREEN}DNS Rate Check デプロイを開始します${NC}"
echo "プロジェクト: $PROJECT_ID"
echo "リージョン: $REGION"
echo "ジョブ名: $JOB_NAME"
echo ""

# プロジェクト設定確認
echo -e "${YELLOW}Google Cloud プロジェクト設定を確認中...${NC}"
gcloud config set project $PROJECT_ID

# Docker イメージビルド & プッシュ
echo -e "${YELLOW}Docker イメージをビルド中...${NC}"
docker build -t ${REGION}-docker.pkg.dev/$PROJECT_ID/$JOB_NAME/$IMAGE_NAME:$IMAGE_TAG .

echo -e "${YELLOW}Docker イメージをプッシュ中...${NC}"
docker push ${REGION}-docker.pkg.dev/$PROJECT_ID/$JOB_NAME/$IMAGE_NAME:$IMAGE_TAG

# Cloud Run Job のデプロイ
echo -e "${YELLOW}Cloud Run Job をデプロイ中...${NC}"

# 既存ジョブが存在する場合は削除
if gcloud run jobs describe $JOB_NAME --region=$REGION > /dev/null 2>&1; then
    echo "既存のジョブを削除します"
    gcloud run jobs delete $JOB_NAME --region=$REGION --quiet
fi

# 新しいジョブを作成
echo "新しいジョブを作成します"
gcloud run jobs create $JOB_NAME \
    --image=${REGION}-docker.pkg.dev/$PROJECT_ID/$JOB_NAME/$IMAGE_NAME:$IMAGE_TAG \
    --memory=2Gi \
    --cpu=2 \
    --max-retries=3 \
    --region=$REGION \
    --set-env-vars=NODE_ENV=production,LOG_LEVEL=info,PROJECT_ID=$PROJECT_ID,BUCKET_NAME=dns-rate-check

echo ""
echo -e "${GREEN}✅ デプロイ完了！${NC}"
echo ""
echo "【DNSレート制限テスト】"
echo "全サーバーテスト:"
echo "  gcloud run jobs execute $JOB_NAME --region=$REGION"
echo ""
echo "特定サーバーのみテスト:"
echo "  gcloud run jobs execute $JOB_NAME --region=$REGION --update-env-vars=SINGLE_SERVER=Cloudflare"
echo ""
echo "【サブドメイン検証】"
echo "基本検証 (SMALL: 5,000サブドメイン, 10 QPS/リゾルバー):"
echo "  gcloud run jobs execute $JOB_NAME --region=$REGION \\"
echo "    --update-env-vars=MODE=subdomain-validation,TARGET_DOMAIN=example.com"
echo ""
echo "中規模検証 (MEDIUM: 20,000サブドメイン, 25 QPS/リゾルバー):"
echo "  gcloud run jobs execute $JOB_NAME --region=$REGION \\"
echo "    --update-env-vars=MODE=subdomain-validation,TARGET_DOMAIN=example.com,SUBDOMAIN_LIST_SIZE=MEDIUM,QPS_PER_RESOLVER=25"
echo ""
echo "大規模検証 (LARGE: 110,000サブドメイン, 50 QPS/リゾルバー):"
echo "  gcloud run jobs execute $JOB_NAME --region=$REGION \\"
echo "    --update-env-vars=MODE=subdomain-validation,TARGET_DOMAIN=example.com,SUBDOMAIN_LIST_SIZE=LARGE,QPS_PER_RESOLVER=50"
echo ""
echo "ログ確認:"
echo "  gcloud logging read \"resource.type=cloud_run_job AND resource.labels.job_name=$JOB_NAME\" --limit=50 --format=\"table(timestamp,textPayload)\""
echo ""
echo "結果確認 (Cloud Storage):"
echo "  gsutil ls gs://dns-rate-check/results/"
echo "  gsutil ls gs://dns-rate-check/subdomain-results/"