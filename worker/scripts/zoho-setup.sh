#!/bin/bash
# One-time Zoho CRM setup for the kjjtech-reviews worker.
# Exchanges a Self Client grant code for a refresh token and stores
# ZOHO_CLIENT_ID, ZOHO_CLIENT_SECRET and ZOHO_REFRESH_TOKEN as worker secrets.
# Nothing secret is printed. Run from the worker/ folder: ./scripts/zoho-setup.sh
set -euo pipefail
cd "$(dirname "$0")/.."

read -rp  "Zoho Client ID: " CID
read -rsp "Zoho Client Secret (hidden): " CSECRET; echo
read -rsp "Grant code from 'Generate Code' (hidden, valid ~10 min): " CODE; echo

RESP=$(curl -s -X POST https://accounts.zoho.com/oauth/v2/token \
  --data-urlencode grant_type=authorization_code \
  --data-urlencode "client_id=$CID" \
  --data-urlencode "client_secret=$CSECRET" \
  --data-urlencode "code=$CODE")

RT=$(printf '%s' "$RESP" | python3 -I -c 'import sys,json; print(json.load(sys.stdin).get("refresh_token",""))')
if [ -z "$RT" ]; then
  ERR=$(printf '%s' "$RESP" | python3 -I -c 'import sys,json; print(json.load(sys.stdin).get("error","unknown error"))')
  echo "Zoho did not return a refresh token: $ERR"
  echo "(The grant code expires fast and works once. Generate a new one and rerun.)"
  exit 1
fi

printf '%s' "$CID"     | npx wrangler secret put ZOHO_CLIENT_ID
printf '%s' "$CSECRET" | npx wrangler secret put ZOHO_CLIENT_SECRET
printf '%s' "$RT"      | npx wrangler secret put ZOHO_REFRESH_TOKEN
echo "Done. Zoho secrets are stored on the worker. Now run: npx wrangler deploy"
