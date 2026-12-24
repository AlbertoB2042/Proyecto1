#!/usr/bin/env bash
# Publica el intercambio. Pensado para correr en AWS CloudShell.
set -euo pipefail
cd "$(dirname "$0")"

# En tu compu las llaves salen de .env; en CloudShell no hace falta.
if [ -f .env ]; then
  # Se lee literal (sin ejecutar nada), para que la clave pueda llevar espacios o símbolos.
  while IFS="=" read -r name value || [ -n "$name" ]; do
    value=${value%$'\r'}
    case $name in AWS_ACCESS_KEY_ID|AWS_SECRET_ACCESS_KEY|ADMIN_KEY) export "$name=$value" ;; esac
  done < .env
fi

export AWS_DEFAULT_REGION=us-east-1
STACK=intercambio
ROOT=baezjimenez.com
DOMAIN=intercambio.$ROOT

ZONE=$(aws route53 list-hosted-zones-by-name --dns-name "$ROOT." \
  --query "HostedZones[?Name=='$ROOT.' && Config.PrivateZone==\`false\`].Id | [0]" --output text)
ZONE=${ZONE##*/}
if [ -z "$ZONE" ] || [ "$ZONE" = "None" ]; then
  echo "No encontré la zona de $ROOT en Route 53 de esta cuenta." >&2
  exit 1
fi

[ -n "${ADMIN_KEY:-}" ] || read -rsp "Elige tu clave de organizador (mínimo 8 caracteres): " ADMIN_KEY; echo
if [ "${#ADMIN_KEY}" -lt 8 ]; then echo "Muy corta." >&2; exit 1; fi

ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
BUCKET=intercambio-codigo-$ACCOUNT
aws s3api head-bucket --bucket "$BUCKET" 2>/dev/null || aws s3 mb "s3://$BUCKET"

aws cloudformation package --template-file template.yaml \
  --s3-bucket "$BUCKET" --output-template-file /tmp/intercambio.yaml >/dev/null

echo "Publicando. La primera vez tarda unos minutos (se crea el certificado)..."
aws cloudformation deploy --template-file /tmp/intercambio.yaml --stack-name "$STACK" \
  --capabilities CAPABILITY_IAM \
  --parameter-overrides "DomainName=$DOMAIN" "HostedZoneId=$ZONE" "AdminKey=$ADMIN_KEY"

echo "Listo: https://$DOMAIN"
