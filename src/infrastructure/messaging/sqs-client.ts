import { SQSClient } from '@aws-sdk/client-sqs';
import type { AppConfig } from '../../config';

/** Cliente SQS. Com endpoint local (LocalStack), usa credenciais de teste. */
export function createSqsClient(config: AppConfig['sqs']): SQSClient {
  return new SQSClient({
    region: config.region,
    ...(config.endpoint
      ? {
          endpoint: config.endpoint,
          credentials: {
            accessKeyId: process.env.AWS_ACCESS_KEY_ID ?? 'test',
            secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY ?? 'test',
          },
        }
      : {}),
  });
}
