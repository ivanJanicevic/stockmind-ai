#!/bin/sh
# Document bucket and the app's storage user (plan E03 D4). Run by the
# minio-init service in docker-compose.yml; safe to run again.
#   - the bucket is created with object lock, which also turns versioning on
#     (object lock can only be enabled when a bucket is created);
#   - the app user may only PutObject and GetObject under org/*: no delete, no
#     version access, no listing. storeDocument writes with If-None-Match: *,
#     so it never replaces an object; a plain put can only add a version,
#     never remove the original one.
set -eu

: "${MINIO_URL:=http://minio:9000}"
: "${S3_BUCKET:=stockmind-documents}"
: "${S3_APP_ACCESS_KEY:=stockmind-app}"
: "${S3_APP_SECRET_KEY:=stockmind-app-secret}"

until mc alias set local "$MINIO_URL" "$MINIO_ROOT_USER" "$MINIO_ROOT_PASSWORD" >/dev/null 2>&1; do sleep 1; done

mc mb --ignore-existing --with-lock "local/$S3_BUCKET"
mc version enable "local/$S3_BUCKET"
# TODO(OQ-32): no default retention until the legal retention period is
# decided (E06-T4); then e.g. mc retention set --default compliance <days>d.

cat > /tmp/stockmind-app-policy.json <<JSON
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": ["s3:PutObject", "s3:GetObject"],
      "Resource": ["arn:aws:s3:::$S3_BUCKET/org/*"]
    }
  ]
}
JSON
mc admin policy create local stockmind-app /tmp/stockmind-app-policy.json
mc admin user add local "$S3_APP_ACCESS_KEY" "$S3_APP_SECRET_KEY"
mc admin user info local "$S3_APP_ACCESS_KEY" --json | grep -q '"policyName": *"stockmind-app"' \
  || mc admin policy attach local stockmind-app --user "$S3_APP_ACCESS_KEY"
echo "bucket $S3_BUCKET ready; app user $S3_APP_ACCESS_KEY may only put and get"
