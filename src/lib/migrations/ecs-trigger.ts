import crypto from 'node:crypto';

interface AwsRequestOptions {
  method: string;
  service: string;
  region: string;
  host: string;
  path: string;
  body: string;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  headers?: Record<string, string>;
}

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return crypto.createHmac('sha256', key).update(data, 'utf8').digest();
}

function sha256Hex(data: string): string {
  return crypto.createHash('sha256').update(data, 'utf8').digest('hex');
}

/**
 * Signs and sends an AWS SigV4 request using node's built-in crypto and fetch.
 */
async function sendSigV4Request(options: AwsRequestOptions): Promise<{ status: number; text: string }> {
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);

  const payloadHash = sha256Hex(options.body);

  const canonicalHeadersMap: Record<string, string> = {
    host: options.host.toLowerCase(),
    'x-amz-date': amzDate,
    ...(options.headers || {}),
  };

  if (options.sessionToken) {
    canonicalHeadersMap['x-amz-security-token'] = options.sessionToken;
  }

  const sortedHeaderKeys = Object.keys(canonicalHeadersMap).sort();
  const canonicalHeaders = sortedHeaderKeys
    .map((key) => `${key.toLowerCase()}:${canonicalHeadersMap[key].trim()}\n`)
    .join('');
  const signedHeaders = sortedHeaderKeys.map((key) => key.toLowerCase()).join(';');

  const canonicalRequest = [
    options.method,
    options.path,
    '', // canonical query string
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const credentialScope = `${dateStamp}/${options.region}/${options.service}/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join('\n');

  const kDate = hmacSha256(`AWS4${options.secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, options.region);
  const kService = hmacSha256(kRegion, options.service);
  const kSigning = hmacSha256(kService, 'aws4_request');
  const signature = crypto.createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex');

  const authorizationHeader = `AWS4-HMAC-SHA256 Credential=${options.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const requestHeaders: Record<string, string> = {
    ...canonicalHeadersMap,
    Authorization: authorizationHeader,
  };

  const response = await fetch(`https://${options.host}${options.path}`, {
    method: options.method,
    headers: requestHeaders,
    body: options.body || undefined,
  });

  const text = await response.text();
  return { status: response.status, text };
}

/**
 * Ensures the ECS migration worker task is running.
 * If desiredCount is currently 0, sets desiredCount to 1 so AWS Fargate starts a worker on demand.
 */
export async function ensureMigrationWorkerRunning(): Promise<{ triggered: boolean; message: string }> {
  const accessKeyId = (process.env.REVLET_AWS_ACCESS_KEY_ID || process.env.AWS_ACCESS_KEY_ID || '').trim();
  const secretAccessKey = (process.env.REVLET_AWS_SECRET_ACCESS_KEY || process.env.AWS_SECRET_ACCESS_KEY || '').trim();
  const region = (process.env.REVLET_AWS_REGION || process.env.AWS_REGION || 'ap-south-1').trim();
  const sessionToken = (process.env.REVLET_AWS_SESSION_TOKEN || process.env.AWS_SESSION_TOKEN || '').trim();

  const cluster = (process.env.MIGRATION_ECS_CLUSTER || 'revlet-migrator').trim();
  const service = (process.env.MIGRATION_ECS_SERVICE || 'revlet-migrator').trim();

  if (!accessKeyId || !secretAccessKey) {
    return { triggered: false, message: 'AWS credentials not configured in environment.' };
  }

  const host = `ecs.${region}.amazonaws.com`;

  try {
    // 1. Describe service to check current desiredCount
    const describeBody = JSON.stringify({
      cluster,
      services: [service],
    });

    const describeRes = await sendSigV4Request({
      method: 'POST',
      service: 'ecs',
      region,
      host,
      path: '/',
      body: describeBody,
      accessKeyId,
      secretAccessKey,
      sessionToken: sessionToken || undefined,
      headers: {
        'content-type': 'application/x-amz-json-1.1',
        'x-amz-target': 'AmazonEC2ContainerServiceV20141113.DescribeServices',
      },
    });

    if (describeRes.status >= 200 && describeRes.status < 300) {
      const data = JSON.parse(describeRes.text);
      const svc = data.services?.[0];
      if (svc && svc.desiredCount > 0) {
        return { triggered: false, message: `Worker service already running (desiredCount=${svc.desiredCount}).` };
      }
    }

    // 2. Set desiredCount = 1 to spin up on demand
    const updateBody = JSON.stringify({
      cluster,
      service,
      desiredCount: 1,
    });

    const updateRes = await sendSigV4Request({
      method: 'POST',
      service: 'ecs',
      region,
      host,
      path: '/',
      body: updateBody,
      accessKeyId,
      secretAccessKey,
      sessionToken: sessionToken || undefined,
      headers: {
        'content-type': 'application/x-amz-json-1.1',
        'x-amz-target': 'AmazonEC2ContainerServiceV20141113.UpdateService',
      },
    });

    if (updateRes.status >= 200 && updateRes.status < 300) {
      return { triggered: true, message: 'ECS worker spin-up requested successfully (desiredCount set to 1).' };
    }

    return { triggered: false, message: `ECS UpdateService returned status ${updateRes.status}: ${updateRes.text}` };
  } catch (err) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    console.warn(`[revlet-migrator] Failed to trigger on-demand ECS worker: ${errorMsg}`);
    return { triggered: false, message: errorMsg };
  }
}
