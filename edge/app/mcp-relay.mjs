// GitHub MCP の中継（実験 11）。作業環境の Box が、実行ロールの SigV4 で呼ぶ（直接か、AgentCore Gateway を経由する）。
// - 利用者は、git の仲介と同じく、呼び出し元の ARN のセッション名にある MicroVM の ID で決める（lib.mjs の callerOf）。
// - 本人のトークン（ボールトの gekko16-<sub>）を付けて、リモートの GitHub MCP へ送る。トークンは作業環境に渡さない。
// - 許可リストのツールだけを通す。tools/call は送る前に判定し、tools/list の応答からは許可リストの外のツールを除く。
// - 記録には、利用者、method、ツールの名前、状態、呼び出し元の ARN の形だけを残す。トークンと引数は残さない。
import { config, callerOf, arnShape, log } from './lib.mjs';
import { githubConfig, tokenOf } from './github.mjs';

const UPSTREAM = 'https://api.githubcopilot.com/mcp/';

// 最初は読み取りのツールだけ。書き込みは git の経路（仲介と credential helper）で行う
export const ALLOWED_TOOLS = new Set([
  'get_me',
  'get_file_contents',
  'search_repositories',
  'search_code',
  'list_commits',
  'get_commit',
  'list_branches',
  'list_tags',
]);

// 引き継ぐ要求のヘッダー（小文字）。Authorization は捨て、本人のトークンに替える
const FORWARD_HEADERS = ['content-type', 'accept', 'mcp-session-id', 'mcp-protocol-version', 'last-event-id'];
// 返す応答のヘッダー
const RETURN_HEADERS = ['content-type', 'mcp-session-id'];

function reply(statusCode, body, headers = {}) {
  return { statusCode, headers: { 'cache-control': 'no-store', ...headers }, body };
}

function rpcError(id, code, message, data) {
  return reply(200, JSON.stringify({ jsonrpc: '2.0', id: id ?? null, error: { code, message, ...(data ? { data } : {}) } }),
    { 'content-type': 'application/json' });
}

// tools/list の結果から、許可リストの外のツールを除く
function filterTools(message) {
  if (message?.result && Array.isArray(message.result.tools)) {
    // 除く前の名前も返す。許可リストを決めるときに、GitHub MCP が出すツールの名前を記録で見るため
    const before = message.result.tools.map((t) => String(t?.name ?? '').slice(0, 60));
    message.result.tools = message.result.tools.filter((t) => ALLOWED_TOOLS.has(t?.name));
    return { message, before, after: message.result.tools.length };
  }
  return { message };
}

// 応答は JSON のことも、SSE（data: の行）のこともある
function filterBody(contentType, text) {
  if (/^application\/json/i.test(contentType)) {
    const r = filterTools(JSON.parse(text));
    return { text: JSON.stringify(r.message), before: r.before, after: r.after };
  }
  if (/^text\/event-stream/i.test(contentType)) {
    let before;
    let after;
    const out = text.split('\n').map((line) => {
      if (!line.startsWith('data:')) return line;
      try {
        const r = filterTools(JSON.parse(line.slice(5)));
        if (r.before !== undefined) ({ before, after } = r);
        return `data: ${JSON.stringify(r.message)}`;
      } catch {
        return line;
      }
    });
    return { text: out.join('\n'), before, after };
  }
  return { text };
}

export async function handler(event) {
  const method = event.requestContext?.http?.method ?? 'POST';
  const who = await callerOf(event);
  const via = arnShape(event.requestContext?.authorizer?.iam?.userArn ?? '');
  if (who.denied) {
    log({ event: 'mcp-denied', why: who.denied, caller: via, microvm: who.key, retries: who.retries });
    return reply(403, JSON.stringify({ error: 'この呼び出し元には、GitHub MCP を中継しない' }), { 'content-type': 'application/json' });
  }
  const { record, key, retries } = who;
  const base = { user: record.user, sub: record.sub, microvm: key, retries, caller: via, httpMethod: method };

  // サーバーから送る通知の流れ（GET）は使わない。MCP の仕様で、405 を返してよい
  if (method === 'GET') return reply(405, '', { allow: 'POST, DELETE' });
  if (method !== 'POST' && method !== 'DELETE') return reply(405, '', { allow: 'POST, DELETE' });

  const raw = event.body ? (event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString('utf8') : event.body) : '';
  let rpc = null;
  if (method === 'POST') {
    try {
      rpc = JSON.parse(raw);
    } catch {
      log({ event: 'mcp-bad-request', ...base });
      return rpcError(null, -32700, 'JSON として読めない');
    }
    if (Array.isArray(rpc)) {
      log({ event: 'mcp-bad-request', why: 'batch', ...base });
      return rpcError(null, -32600, '一括の要求は中継しない');
    }
  }
  const rpcMethod = rpc?.method;
  const tool = rpcMethod === 'tools/call' ? String(rpc?.params?.name ?? '') : undefined;
  if (tool !== undefined && !ALLOWED_TOOLS.has(tool)) {
    log({ event: 'mcp-tool-denied', ...base, method: rpcMethod, tool: tool.slice(0, 100) });
    return rpcError(rpc.id, -32601, `ツール ${tool.slice(0, 100)} は、この作業環境では許していない`);
  }

  if (!(await githubConfig())) return rpcError(rpc?.id, -32001, 'GitHub との連携が用意されていない');
  let token;
  try {
    token = await tokenOf(record.sub);
  } catch (e) {
    log({ event: 'mcp-error', ...base, where: 'token', name: e.name, message: String(e.message).slice(0, 300) });
    return rpcError(rpc?.id, -32002, 'GitHub のトークンを取り出せなかった');
  }
  if (!token) {
    const c = await config();
    const connectUrl = `https://${c.domain}/_gekko16/settings`;
    log({ event: 'mcp', ...base, method: rpcMethod, tool, linked: false });
    return rpcError(rpc?.id, -32003, `GitHub と連携していない。${connectUrl} で連携してから、新しい会話を始めてほしい`, { connectUrl });
  }

  const headers = { authorization: `Bearer ${token}`, 'x-mcp-readonly': 'true', 'user-agent': 'gekko16-mcp-relay' };
  for (const h of FORWARD_HEADERS) {
    const v = event.headers?.[h];
    if (v) headers[h] = v;
  }
  let res;
  try {
    res = await fetch(UPSTREAM, { method, headers, body: method === 'POST' ? raw : undefined, signal: AbortSignal.timeout(25_000) });
  } catch (e) {
    log({ event: 'mcp-error', ...base, where: 'upstream', name: e.name, message: String(e.message).slice(0, 300) });
    return rpcError(rpc?.id, -32004, 'GitHub MCP に届かなかった');
  }
  const contentType = res.headers.get('content-type') ?? '';
  let text = await res.text();
  let listed;
  if (rpcMethod === 'tools/list' && res.ok) {
    try {
      const r = filterBody(contentType, text);
      text = r.text;
      listed = { offered: r.before?.length, kept: r.after, names: r.before?.slice(0, 120) };
    } catch (e) {
      log({ event: 'mcp-error', ...base, where: 'filter', name: e.name });
      return rpcError(rpc?.id, -32005, 'ツールの一覧を読めなかった');
    }
  }
  const out = {};
  for (const h of RETURN_HEADERS) {
    const v = res.headers.get(h);
    if (v) out[h] = v;
  }
  log({ event: 'mcp', ...base, method: rpcMethod, tool, linked: true, status: res.status, ...(listed ? { tools: listed } : {}) });
  return reply(res.status, text, out);
}
