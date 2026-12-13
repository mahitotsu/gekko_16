// GitHub との連携（実験 10）。トークンは AgentCore Identity のトークンボールトに置く。
//   - 登録: 画面の Lambda が、セッションのクッキーで決めた利用者として、GitHub の認可（3LO）を始め、戻りで完了させる
//   - 取り出し: 仲介の Lambda（broker.mjs）が、呼び出し元の実行ロールで決めた利用者のトークンを返す
// GetWorkloadAccessTokenForUserId は userId を検証しない。利用者を決めるのは、この 2 つの Lambda だけにする
// （作業環境の実行ロールには、AgentCore Identity の権限を与えない）。
import {
  BedrockAgentCoreClient, GetWorkloadAccessTokenForUserIdCommand, GetResourceOauth2TokenCommand,
  CompleteResourceTokenAuthCommand,
} from '@aws-sdk/client-bedrock-agentcore';
import { SUB, config } from './lib.mjs';

const agentcore = new BedrockAgentCoreClient({});
// GitHub App ではスコープは使われない（権限はアプリの設定で決まる）。OAuth App に替えたときに push できる最小のスコープ
const SCOPES = ['repo'];
export const RETURN_PATH = '/_gekko16/github/callback';

// ボールトの鍵になる利用者の ID。Cognito の sub（アカウントごとの ID）で作る。画面と仲介で同じ形にする。
// 利用者名ではないので、同じ名前で登録し直した人は、前の人の連携を使えない（実験 13）
function userIdOf(sub) {
  if (!SUB.test(sub ?? '')) throw new Error('sub の形が正しくない');
  return `gekko16-${sub}`;
}

// 連携の設定（デプロイで GitHub App の Client ID を渡したときだけある）
export async function githubConfig() {
  return (await config()).github ?? null;
}

async function request(sub, { force = false } = {}) {
  const c = await config();
  const { workloadAccessToken } = await agentcore.send(new GetWorkloadAccessTokenForUserIdCommand({
    workloadName: c.github.workloadName, userId: userIdOf(sub),
  }));
  return agentcore.send(new GetResourceOauth2TokenCommand({
    workloadIdentityToken: workloadAccessToken,
    resourceCredentialProviderName: c.github.providerName,
    scopes: SCOPES,
    oauth2Flow: 'USER_FEDERATION',
    resourceOauth2ReturnUrl: `https://${c.domain}${RETURN_PATH}`,
    forceAuthentication: force,
  }));
}

// 連携済みならトークン、未連携なら null。未連携のときに返る認可 URL は捨てる（本人が画面で始める）
export async function tokenOf(sub) {
  const r = await request(sub);
  return r.accessToken ?? null;
}

// 連携を始める。GitHub の認可 URL を返す（10 分有効）
export async function startLink(sub) {
  const r = await request(sub, { force: true });
  if (!r.authorizationUrl) throw new Error('認可 URL が返らなかった');
  return r.authorizationUrl;
}

// GitHub から戻ったあと。sessionUri の持ち主と、セッションの利用者が違えば、AgentCore が拒否する
export async function completeLink(sub, sessionUri) {
  await agentcore.send(new CompleteResourceTokenAuthCommand({
    sessionUri, userIdentifier: { userId: userIdOf(sub) },
  }));
}
