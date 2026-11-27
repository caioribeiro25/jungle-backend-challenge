#!/bin/bash
set -euo pipefail

# DLQ primeiro: a fila principal referencia o ARN dela.
awslocal sqs create-queue \
  --queue-name wager-transactions-dlq.fifo \
  --attributes FifoQueue=true,MessageRetentionPeriod=1209600

DLQ_ARN=$(awslocal sqs get-queue-attributes \
  --queue-url http://localhost:4566/000000000000/wager-transactions-dlq.fifo \
  --attribute-names QueueArn --query 'Attributes.QueueArn' --output text)

# maxReceiveCount=5: depois de 5 entregas sem ack, o SQS move a mensagem para a DLQ.
# VisibilityTimeout=30: tempo que a mensagem fica invisível enquanto um worker processa.
awslocal sqs create-queue \
  --queue-name wager-transactions.fifo \
  --attributes "{
    \"FifoQueue\": \"true\",
    \"VisibilityTimeout\": \"30\",
    \"RedrivePolicy\": \"{\\\"deadLetterTargetArn\\\":\\\"${DLQ_ARN}\\\",\\\"maxReceiveCount\\\":\\\"5\\\"}\"
  }"

# Eventos de integração publicados pela outbox (Bloco 8).
# MessageGroupId = aggregateId (ordem por agregado); dedup pelo eventId.
awslocal sqs create-queue   --queue-name wagering-events.fifo   --attributes FifoQueue=true,MessageRetentionPeriod=1209600

echo "SQS queues ready"
