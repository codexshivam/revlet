#!/bin/sh
set -eu
dir=$(CDPATH='' cd "$(dirname "$0")" && pwd)
keyid=$(aws kms describe-key --region ap-south-1 --key-id alias/revlet-mail-recovery --query KeyMetadata.Arn --output text)
case "$keyid" in arn:aws:kms:ap-south-1:062606955627:key/*) ;; *) exit 1;; esac
pub=$(aws kms get-public-key --region ap-south-1 --key-id "$keyid" --query PublicKey --output text)
test -n "$pub"
cd "$dir/../../../revlet-website"
WRANGLER_HIDE_BANNER=true npx --no-install wrangler deploy --config "$dir/wrangler.toml" --var "KEY_ID:$keyid" --var "PUBLIC_KEY:$pub" "$@"
