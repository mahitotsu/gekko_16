// 利用者を登録・削除する管理者のスクリプト（実験 13）。CDK のデプロイは要らない。手元の管理者の資格情報で動かす。
//   node edge/admin-user.mjs add <名前> <メール>            … 招待する。Cognito が仮のパスワードをメールで送る
//   node edge/admin-user.mjs add <名前> <メール> --viewer   … 閲覧だけの利用者を招待する（作業環境のグループに入れない）
//   node edge/admin-user.mjs resend <名前>                  … 招待のメールを送り直す（仮のパスワードは 7 日で切れる）
//   node edge/admin-user.mjs remove <名前>                  … グループから外し、ユーザーを無効にする。データは残す
//   node edge/admin-user.mjs delete <名前> [--legacy-folder] … 利用者とデータをすべて消す（下の順）
//   node edge/admin-user.mjs list                           … 利用者と、初期化の状態を出す
//   node edge/admin-user.mjs folders                        … EFS の /users の下のフォルダを出す
// パスワードは扱わない。仮のパスワードは Cognito が作ってメールで送り、管理者は見ない。メールアドレスは出力に出さない。
// 作業環境の初期化（EFS のアクセスポイントを作る）は、利用者が初回のログインの後に、トップページのボタンで行う。
// delete の順: MicroVM を終了 → 入口のセッションと行き先を消す → EFS のフォルダ（/users/<sub>）を消す → アクセスポイントを消す
//   → 利用者の表の項目を消す → Cognito のユーザーを消す。--legacy-folder は、前の版のフォルダ（/users/<名前>）も消す。
// GitHub との連携（AgentCore Identity のボールト。鍵は gekko16-<sub>）は消さない。新しいアカウントは sub が違うので届かない。
import { createRequire } from 'node:module';

const require = createRequire(new URL('./app/package.json', import.meta.url));
const load = (name) => import(require.resolve(name));
await load('@aws-sdk/signature-v4a');
const {
  CognitoIdentityProviderClient, AdminCreateUserCommand, AdminAddUserToGroupCommand, AdminRemoveUserFromGroupCommand,
  AdminDisableUserCommand, AdminDeleteUserCommand, AdminGetUserCommand, ListUsersCommand, AdminListGroupsForUserCommand,
} = await load('@aws-sdk/client-cognito-identity-provider');
const { SSMClient, GetParameterCommand } = await load('@aws-sdk/client-ssm');
const { DynamoDBClient } = await load('@aws-sdk/client-dynamodb');
const { DynamoDBDocumentClient, UpdateCommand, GetCommand, DeleteCommand } = await load('@aws-sdk/lib-dynamodb');
const { LambdaClient, InvokeCommand } = await load('@aws-sdk/client-lambda');
const { EFSClient, DeleteAccessPointCommand } = await load('@aws-sdk/client-efs');
const { LambdaMicrovmsClient, GetMicrovmCommand, TerminateMicrovmCommand } = await load('@aws-sdk/client-lambda-microvms');
const {
  CloudFrontKeyValueStoreClient, DescribeKeyValueStoreCommand, GetKeyCommand, UpdateKeysCommand,
} = await load('@aws-sdk/client-cloudfront-keyvaluestore');

const REGION = 'ap-northeast-1';
const JANITOR = 'gekko16-efs-janitor';
const NAME = /^[a-z0-9][a-z0-9-]{0,31}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const SUB = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const [command, name, ...rest] = process.argv.slice(2);
const flags = rest.filter((a) => a.startsWith('--'));
const args = rest.filter((a) => !a.startsWith('--'));

const ssm = new SSMClient({ region: REGION });
const c = JSON.parse((await ssm.send(new GetParameterCommand({ Name: '/gekko16/edge/config' }))).Parameter.Value);
const cognito = new CognitoIdentityProviderClient({ region: REGION });
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region: REGION }));
const pool = { UserPoolId: c.userPoolId };

function out(fields) {
  console.log(JSON.stringify(fields));
}

function fail(message) {
  console.error(message);
  process.exit(2);
}

function needName() {
  if (!NAME.test(name ?? '')) fail('利用者名は、英小文字・数字・ハイフンの 32 文字以内にする');
}

async function janitor(payload) {
  const r = await new LambdaClient({ region: REGION }).send(new InvokeCommand({
    FunctionName: JANITOR, Payload: Buffer.from(JSON.stringify(payload)),
  }));
  const body = JSON.parse(Buffer.from(r.Payload ?? []).toString() || 'null');
  if (r.FunctionError) throw new Error(`片付けの Lambda が失敗した: ${JSON.stringify(body).slice(0, 300)}`);
  return body;
}

async function getItem(user) {
  return (await ddb.send(new GetCommand({ TableName: c.usersTable, Key: { user }, ConsistentRead: true }))).Item ?? null;
}

async function cognitoSub(user) {
  try {
    const u = await cognito.send(new AdminGetUserCommand({ ...pool, Username: user }));
    return u.UserAttributes?.find((a) => a.Name === 'sub')?.Value ?? null;
  } catch (e) {
    if (e.name === 'UserNotFoundException') return null;
    throw e;
  }
}

// 入口のセッションと行き先（KVS）を消す。ない行を消すと失敗になるので、ある行だけを消す
async function deleteKvsRows(user) {
  const kvs = new CloudFrontKeyValueStoreClient({ region: 'us-east-1' });
  const get = async (Key) => {
    try {
      return (await kvs.send(new GetKeyCommand({ KvsARN: c.kvsArn, Key }))).Value;
    } catch (e) {
      if (e.name === 'ResourceNotFoundException') return null;
      throw e;
    }
  };
  const index = [`u:${user}:session`, `u:${user}:prev`, `u:${user}:target`, `u:${user}:token`];
  const keys = [];
  for (const k of index) {
    const v = await get(k);
    if (v === null) continue;
    keys.push(k);
    if (k.endsWith(':session') || k.endsWith(':prev')) {
      if (/^[0-9a-f]{64}$/.test(v) && (await get(`s:${v}`)) !== null) keys.push(`s:${v}`);
    }
  }
  if (keys.length === 0) return 0;
  const { ETag } = await kvs.send(new DescribeKeyValueStoreCommand({ KvsARN: c.kvsArn }));
  await kvs.send(new UpdateKeysCommand({ KvsARN: c.kvsArn, IfMatch: ETag, Deletes: [...new Set(keys)].map((Key) => ({ Key })) }));
  return new Set(keys).size;
}

async function terminateMicrovm(item) {
  const id = item?.vm?.microvmId;
  if (!id) return null;
  const mv = new LambdaMicrovmsClient({ region: REGION });
  try {
    const vm = await mv.send(new GetMicrovmCommand({ microvmIdentifier: id }));
    if (['TERMINATING', 'TERMINATED'].includes(vm.state)) return vm.state;
    await mv.send(new TerminateMicrovmCommand({ microvmIdentifier: id }));
    return 'terminated';
  } catch (e) {
    if (e.name === 'ResourceNotFoundException') return 'missing';
    throw e;
  }
}

if (command === 'add') {
  needName();
  const email = args[0] ?? '';
  if (!EMAIL.test(email)) fail('メールアドレスを渡す: add <名前> <メール> [--viewer]');
  try {
    await cognito.send(new AdminCreateUserCommand({
      ...pool, Username: name, DesiredDeliveryMediums: ['EMAIL'],
      UserAttributes: [{ Name: 'email', Value: email }, { Name: 'email_verified', Value: 'true' }],
    }));
    out({ user: name, invited: true, note: '仮のパスワードを、Cognito がメールで送った' });
  } catch (e) {
    if (e.name !== 'UsernameExistsException') throw e;
    fail(`${name} はすでにいる。登録し直すときは、先に delete する`);
  }
  if (!flags.includes('--viewer')) {
    await cognito.send(new AdminAddUserToGroupCommand({ ...pool, Username: name, GroupName: c.workspaceGroup }));
    out({ user: name, group: c.workspaceGroup });
  }
} else if (command === 'resend') {
  needName();
  await cognito.send(new AdminCreateUserCommand({
    ...pool, Username: name, MessageAction: 'RESEND', DesiredDeliveryMediums: ['EMAIL'],
  }));
  out({ user: name, resent: true });
} else if (command === 'remove') {
  needName();
  await cognito.send(new AdminRemoveUserFromGroupCommand({ ...pool, Username: name, GroupName: c.workspaceGroup }));
  await cognito.send(new AdminDisableUserCommand({ ...pool, Username: name }));
  // 今のセッション（最長 8 時間）でも、新しい起動はワーカーが断る
  await ddb.send(new UpdateCommand({
    TableName: c.usersTable, Key: { user: name },
    UpdateExpression: 'SET #m = :f', ExpressionAttributeNames: { '#m': 'member' }, ExpressionAttributeValues: { ':f': false },
  }));
  out({ user: name, removedFromGroup: true, disabled: true, note: 'EFS のファイルとアクセスポイントは残る' });
} else if (command === 'delete') {
  needName();
  const item = await getItem(name);
  const sub = item?.sub ?? (await cognitoSub(name));
  out({ user: name, step: 'microvm', result: await terminateMicrovm(item) });
  out({ user: name, step: 'entrance', deletedRows: await deleteKvsRows(name) });
  if (SUB.test(sub ?? '')) out({ user: name, step: 'folder', ...(await janitor({ action: 'delete', dir: sub })) });
  if (flags.includes('--legacy-folder')) out({ user: name, step: 'legacy-folder', ...(await janitor({ action: 'delete', dir: name })) });
  if (item?.accessPointId) {
    try {
      await new EFSClient({ region: REGION }).send(new DeleteAccessPointCommand({ AccessPointId: item.accessPointId }));
      out({ user: name, step: 'access-point', deleted: item.accessPointId });
    } catch (e) {
      if (e.name !== 'AccessPointNotFound') throw e;
    }
  }
  await ddb.send(new DeleteCommand({ TableName: c.usersTable, Key: { user: name } }));
  out({ user: name, step: 'record', deleted: true });
  try {
    await cognito.send(new AdminDeleteUserCommand({ ...pool, Username: name }));
    out({ user: name, step: 'cognito', deleted: true });
  } catch (e) {
    if (e.name !== 'UserNotFoundException') throw e;
    out({ user: name, step: 'cognito', deleted: false, note: 'いなかった' });
  }
} else if (command === 'list') {
  const users = [];
  let token;
  do {
    const r = await cognito.send(new ListUsersCommand({ ...pool, PaginationToken: token }));
    users.push(...(r.Users ?? []));
    token = r.PaginationToken;
  } while (token);
  for (const u of users) {
    const groups = (await cognito.send(new AdminListGroupsForUserCommand({ ...pool, Username: u.Username }))).Groups ?? [];
    const item = await getItem(u.Username);
    out({
      user: u.Username, enabled: u.Enabled, status: u.UserStatus,
      workspace: groups.some((g) => g.GroupName === c.workspaceGroup),
      setup: item?.setup ?? null, accessPoint: item?.accessPointId ?? null, vm: item?.vm?.phase ?? null,
    });
  }
} else if (command === 'folders') {
  out(await janitor({ action: 'list' }));
} else {
  fail('使い方: node edge/admin-user.mjs add <名前> <メール> [--viewer] | resend <名前> | remove <名前> | delete <名前> [--legacy-folder] | list | folders');
}

