// Minimal S3-compatible client (SigV4, path-style) with zero dependencies.
// Works with Cloudflare R2, AWS S3, Backblaze B2, MinIO and anything else
// that speaks the S3 API. Only what session-sync needs: list, get, put, delete.

import { createHash, createHmac } from 'node:crypto';

const sha256hex = (data) => createHash('sha256').update(data).digest('hex');
const hmac = (key, data) => createHmac('sha256', key).update(data).digest();

// RFC 3986 encoding, as SigV4 requires (encodeURIComponent leaves !'()* alone).
export const rfc3986 = (s) =>
  encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());

const encodePath = (path) => path.split('/').map(rfc3986).join('/');

export function canonicalQuery(query = {}) {
  return Object.entries(query)
    .filter(([, v]) => v !== undefined && v !== null)
    .map(([k, v]) => [rfc3986(k), rfc3986(String(v))])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
}

// Returns the headers to send (including Authorization). `path` must already be
// URI-encoded; `headers` are extra headers to sign.
export function signRequest({
  method,
  host,
  path,
  query = {},
  headers = {},
  payloadHash,
  accessKeyId,
  secretAccessKey,
  region,
  service = 's3',
  now = new Date(),
}) {
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const date = amzDate.slice(0, 8);
  const all = { host, 'x-amz-date': amzDate };
  for (const [k, v] of Object.entries(headers)) all[k.toLowerCase()] = v;
  const names = Object.keys(all).sort();
  const canonicalHeaders = names.map((n) => `${n}:${String(all[n]).trim().replace(/\s+/g, ' ')}\n`).join('');
  const signedHeaders = names.join(';');
  const canonicalRequest = [method, path, canonicalQuery(query), canonicalHeaders, signedHeaders, payloadHash].join('\n');
  const scope = `${date}/${region}/${service}/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256hex(canonicalRequest)].join('\n');
  let key = hmac('AWS4' + secretAccessKey, date);
  for (const part of [region, service, 'aws4_request']) key = hmac(key, part);
  const signature = createHmac('sha256', key).update(stringToSign).digest('hex');
  const out = { ...all };
  delete out.host; // fetch sets it
  out.authorization = `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  return out;
}

const decodeXml = (s) =>
  s
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/g, '&');

const tag = (xml, name) => {
  const m = xml.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`));
  return m ? decodeXml(m[1]) : undefined;
};

const cleanEtag = (etag) => (etag || '').replace(/^W\//, '').replace(/"/g, '');

export class S3Error extends Error {
  constructor(message, status, code) {
    super(message);
    this.name = 'S3Error';
    this.status = status;
    this.code = code;
  }
}

export class S3Backend {
  constructor({ endpoint, bucket, region = 'auto', accessKeyId, secretAccessKey, timeoutMs = 120000 }) {
    if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) {
      throw new Error('s3 backend needs endpoint, bucket, accessKeyId and secretAccessKey');
    }
    this.url = new URL(endpoint);
    this.bucket = bucket;
    this.region = region || 'auto';
    this.accessKeyId = accessKeyId;
    this.secretAccessKey = secretAccessKey;
    this.timeoutMs = timeoutMs;
  }

  describe() {
    return `s3://${this.bucket} at ${this.url.host}`;
  }

  async request(method, key, { query = {}, body, headers = {}, okStatuses = [200] } = {}) {
    const path = '/' + encodePath(this.bucket) + (key ? '/' + encodePath(key) : '');
    const payload = body ?? Buffer.alloc(0);
    const payloadHash = sha256hex(payload);
    const signed = signRequest({
      method,
      host: this.url.host,
      path,
      query,
      headers: { ...headers, 'x-amz-content-sha256': payloadHash },
      payloadHash,
      accessKeyId: this.accessKeyId,
      secretAccessKey: this.secretAccessKey,
      region: this.region,
    });
    const qs = canonicalQuery(query);
    const res = await fetch(`${this.url.origin}${path}${qs ? '?' + qs : ''}`, {
      method,
      headers: signed,
      body: body === undefined ? undefined : body,
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!okStatuses.includes(res.status)) {
      const text = await res.text().catch(() => '');
      const code = tag(text, 'Code');
      const msg = tag(text, 'Message');
      throw new S3Error(`${method} ${key || '(bucket)'} failed: HTTP ${res.status}${code ? ` ${code}` : ''}${msg ? ` - ${msg}` : ''}`, res.status, code);
    }
    return res;
  }

  // -> [{ key, size, etag, lastModified: Date }]. shallow: only objects directly
  // under the prefix, not the ones inside deeper "folders".
  async list(prefix, { shallow = false } = {}) {
    const out = [];
    let token;
    do {
      const res = await this.request('GET', '', {
        query: { 'list-type': '2', prefix, 'continuation-token': token, delimiter: shallow ? '/' : undefined },
      });
      const xml = await res.text();
      for (const block of xml.split('<Contents>').slice(1)) {
        out.push({
          key: tag(block, 'Key'),
          size: Number(tag(block, 'Size')),
          etag: cleanEtag(tag(block, 'ETag')),
          lastModified: new Date(tag(block, 'LastModified')),
        });
      }
      token = tag(xml, 'IsTruncated') === 'true' ? tag(xml, 'NextContinuationToken') : undefined;
    } while (token);
    return out;
  }

  // -> Buffer (with an `etag` property), or null when the object does not exist
  async get(key) {
    const res = await this.request('GET', key, { okStatuses: [200, 404] });
    if (res.status === 404) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    buf.etag = cleanEtag(res.headers.get('etag'));
    return buf;
  }

  // -> { etag }. With ifMatch (an etag) or ifNoneMatch ('*') the write only
  // happens if the object is still what the caller saw; otherwise it throws an
  // error with `conflict: true`.
  async put(key, buffer, contentType = 'application/octet-stream', { ifMatch, ifNoneMatch } = {}) {
    const headers = { 'content-type': contentType };
    if (ifMatch) headers['if-match'] = `"${ifMatch}"`;
    if (ifNoneMatch) headers['if-none-match'] = ifNoneMatch;
    let res;
    try {
      res = await this.request('PUT', key, { body: buffer, headers });
    } catch (e) {
      if (e.status === 412) e.conflict = true;
      throw e;
    }
    await res.arrayBuffer().catch(() => {});
    return { etag: cleanEtag(res.headers.get('etag')) };
  }

  async del(key) {
    const res = await this.request('DELETE', key, { okStatuses: [200, 204, 404] });
    await res.arrayBuffer().catch(() => {});
  }
}
